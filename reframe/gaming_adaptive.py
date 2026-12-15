"""
gaming_adaptive.py  —  Adaptive gaming reframe for EDITED gaming videos.

Unlike gaming_split.py (which assumes a fixed corner webcam the whole clip),
this handles edited content that CUTS between full-screen face, gameplay, and
cam+gameplay. It detects what each shot IS and lays it out the right way:

  TALKING_HEAD   (big face)            -> frame the face full-screen 9:16
  CAM_PLUS_GAME  (small corner face)   -> split: facecam top / gameplay bottom
  PURE_GAMEPLAY  (no face)             -> reframe the gameplay full-screen 9:16

Then every shot is rendered with its own layout and concatenated, so the clip
flows naturally instead of chopping a finished edit in half.

Usage:
    python gaming_adaptive.py <input_video> <output_video> [start] [end]
"""

import sys, os, glob, subprocess, math, time, shutil, warnings, traceback
from pathlib import Path

import numpy as np
import cv2
import torch

warnings.filterwarnings("ignore")

_ROOT   = Path(__file__).resolve().parent.parent   # repo root (this file lives in reframe/)
_VENDOR = _ROOT / "vendor_lightasd"
_ASD_MODEL = str(_VENDOR / "weight" / "finetuning_TalkSet.model")
sys.path.insert(0, str(_VENDOR))
_PREV_CWD = os.getcwd()
os.chdir(str(_VENDOR))
from scenedetect import detect, ContentDetector        # noqa: E402
from model.faceDetector.s3fd import S3FD                # noqa: E402
from ASD import ASD                                     # noqa: E402  (Light-ASD)
import python_speech_features                           # noqa: E402
from scipy.io import wavfile                            # noqa: E402
os.chdir(_PREV_CWD)

DEVICE = "cpu"
ASD_DURATIONS = [1, 1, 2]   # multi-window averaging for the talking score
TALK_SCORE_MIN = 0.0        # Light-ASD: mean score > 0 == lips sync with audio

TARGET_H = int(os.environ.get("OUTPUT_HEIGHT", "1920"))
TARGET_W = int(round(TARGET_H * 9 / 16)) // 2 * 2
FACECAM_H  = int(round(TARGET_H * 0.40)) // 2 * 2
GAMEPLAY_H = TARGET_H - FACECAM_H

# Detection
DET_FPS    = 8            # detection frame sampling rate
DET_SCALE  = 0.5
DET_CONF   = 0.9

# Shot classification (face HEIGHT as fraction of frame height)
BIG_FACE_RATIO   = 0.20   # >=20% of frame height -> talking head
CAM_FACE_MIN     = 0.035  # below this (and not corner) -> ignore as noise
FACE_PRESENT_FRC = 0.35   # face must appear in >=35% of a shot's frames to count
CORNER_EDGE      = 0.28   # "corner" = centre within 28% of a frame edge

# Talking-head framing
TH_FACE_FILL  = 0.38      # face height ~38% of crop height
TH_ZOOM_MIN_H = 0.55      # don't crop tighter than 55% of source height
TH_HEADROOM   = 0.06

# Facecam (split top) framing
FC_EXPAND_H   = 2.3
FC_HEADROOM   = 0.35


def _run(cmd, timeout=900):
    return subprocess.run(cmd, shell=True, stdout=subprocess.DEVNULL,
                          stderr=subprocess.PIPE, timeout=timeout)


def even(v):
    v = int(round(v))
    return v - (v % 2)


GRID = 12   # spatial grid for clustering a persistent webcam


def detect_faces(frames, orig_w, orig_h):
    """
    All faces per sampled frame -> list[frame] of list[(cx,cy,fw,fh)] in ORIGINAL
    pixel coords. Detection frames are normalised to 720p (see extraction) so that
    small corner webcams are large enough for S3FD; we scale coords back here.
    """
    os.chdir(str(_VENDOR))
    det = S3FD(device=DEVICE)
    os.chdir(_PREV_CWD)
    out = []
    t0 = time.time()
    for i, fn in enumerate(frames):
        img = cv2.imread(fn)
        if img is None:
            out.append([]); continue
        dh, dw = img.shape[:2]
        sx, sy = orig_w / dw, orig_h / dh        # detection -> original scale
        rgb = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
        boxes = det.detect_faces(rgb, conf_th=DET_CONF, scales=[DET_SCALE])
        out.append([(((b[0]+b[2])/2)*sx, ((b[1]+b[3])/2)*sy,
                     (b[2]-b[0])*sx, (b[3]-b[1])*sy) for b in boxes])
        if i % 50 == 0:
            print(f"[face] {i}/{len(frames)} ({time.time()-t0:.0f}s)", flush=True)
    return out


def largest_per_frame(frames_faces):
    """Reduce all-faces -> largest face per frame (or None)."""
    return [max(ff, key=lambda p: p[2]*p[3]) if ff else None for ff in frames_faces]


def is_edge(cx, cy, w, h):
    """Near ANY edge (left/right/top/bottom). Webcams sit on a side or corner,
    not necessarily a true corner. Size + persistence gates reject false hits."""
    near_x = cx < CORNER_EDGE * w or cx > (1 - CORNER_EDGE) * w
    near_y = cy < CORNER_EDGE * h or cy > (1 - CORNER_EDGE) * h
    return near_x or near_y


def detect_persistent_cam(frames_faces, orig_w, orig_h):
    """
    A real webcam is a SMALL corner face FIXED in one spot across most of the
    clip. In-game character faces wander, so they scatter across grid cells and
    never dominate one. We grid-cluster all small corner faces and require one
    cell to appear in >=50% of frames. Returns cam region (cx,cy,fw,fh) or None.
    """
    n = len(frames_faces)
    if n == 0:
        return None
    cells = {}     # gridkey -> {frame indices} and points
    for fi, ff in enumerate(frames_faces):
        for p in ff:
            if p[3] / orig_h < BIG_FACE_RATIO and is_edge(p[0], p[1], orig_w, orig_h):
                key = (int(p[0] / orig_w * GRID), int(p[1] / orig_h * GRID))
                cell = cells.setdefault(key, {"frames": set(), "pts": []})
                cell["frames"].add(fi)
                cell["pts"].append(p)
    if not cells:
        return None
    best = max(cells.values(), key=lambda c: len(c["frames"]))
    if len(best["frames"]) / n < 0.5:        # not present long enough -> not a cam
        return None
    arr = np.array(best["pts"])
    return (float(np.median(arr[:, 0])), float(np.median(arr[:, 1])),
            float(np.median(arr[:, 2])), float(np.median(arr[:, 3])))


def _median_face(faces):
    arr = np.array(faces)
    return (float(np.median(arr[:, 0])), float(np.median(arr[:, 1])),
            float(np.median(arr[:, 2])), float(np.median(arr[:, 3])))


def persistent_clusters(frames_faces, orig_w, orig_h, min_cov=0.3, top=4):
    """All persistent small edge-face clusters (candidate cams AND look-alike
    avatars). ASD decides which are real talking people. Returns [(region, cov)]."""
    n = len(frames_faces)
    if n == 0:
        return []
    cells = {}
    for fi, ff in enumerate(frames_faces):
        for p in ff:
            if p[3] / orig_h < BIG_FACE_RATIO and is_edge(p[0], p[1], orig_w, orig_h):
                key = (int(p[0] / orig_w * GRID), int(p[1] / orig_h * GRID))
                c = cells.setdefault(key, {"frames": set(), "pts": []})
                c["frames"].add(fi); c["pts"].append(p)
    out = []
    for c in cells.values():
        cov = len(c["frames"]) / n
        if cov >= min_cov:
            arr = np.array(c["pts"])
            out.append(((float(np.median(arr[:, 0])), float(np.median(arr[:, 1])),
                         float(np.median(arr[:, 2])), float(np.median(arr[:, 3]))), cov))
    out.sort(key=lambda x: -x[1])
    return out[:top]


def load_asd():
    os.chdir(str(_VENDOR))
    a = ASD(device=DEVICE)
    a.loadParameters(_ASD_MODEL)
    a.eval()
    os.chdir(_PREV_CWD)
    return a


def face_clip_gray(avi, box, t0, t1, tmp, orig_w, orig_h):
    """Crop a padded square around the face region over [t0,t1] -> 112x112 gray
    frames @25fps for Light-ASD."""
    cx, cy, fw, fh = box
    s = even(min(max(fw, fh) * 2.0, orig_w, orig_h))
    if s < 16:
        return []
    x = even(max(0, min(cx - s / 2, orig_w - s)))
    y = even(max(0, min(cy - s / 2, orig_h - s)))
    out = tmp / "face_asd.avi"
    _run(f'ffmpeg -y -ss {t0:.3f} -to {t1:.3f} -i "{avi}" '
         f'-vf "crop={s}:{s}:{x}:{y},scale=224:224,fps=25" -an "{out}"')
    if not out.exists():
        return []
    cap = cv2.VideoCapture(str(out))
    frames = []
    while True:
        ok, fr = cap.read()
        if not ok:
            break
        g = cv2.cvtColor(fr, cv2.COLOR_BGR2GRAY)
        g = cv2.resize(g, (224, 224))[56:168, 56:168]
        frames.append(g)
    cap.release()
    try: out.unlink()
    except OSError: pass
    return frames


def asd_score(asd, gray_frames, audio_slice):
    """Mean Light-ASD talking score: lips-vs-audio sync. >0 == talking."""
    if len(gray_frames) == 0 or len(audio_slice) < 400:
        return -5.0
    aF = python_speech_features.mfcc(audio_slice, 16000, numcep=13,
                                     winlen=0.025, winstep=0.010)
    vF = np.array(gray_frames)
    length = min((aF.shape[0] - aF.shape[0] % 4) / 100, vF.shape[0])
    if length < 0.2:
        return -5.0
    aF = aF[:int(round(length * 100)), :]
    vF = vF[:int(round(length * 25)), :, :]
    passes = []
    for dur in ASD_DURATIONS:
        batches = int(math.ceil(length / dur))
        scores = []
        with torch.no_grad():
            for i in range(batches):
                a = torch.FloatTensor(aF[i*dur*100:(i+1)*dur*100, :]).unsqueeze(0).to(DEVICE)
                v = torch.FloatTensor(vF[i*dur*25:(i+1)*dur*25, :, :]).unsqueeze(0).to(DEVICE)
                if a.shape[1] == 0 or v.shape[1] == 0:
                    continue
                eA = asd.model.forward_audio_frontend(a)
                eV = asd.model.forward_visual_frontend(v)
                out = asd.model.forward_audio_visual_backend(eA, eV)
                scores.extend(asd.lossAV.forward(out, labels=None))
        passes.append(scores)
    m = min((len(p) for p in passes), default=0)
    if m == 0:
        return -5.0
    return float(np.mean(np.array([p[:m] for p in passes], dtype=float)))


def classify_shot(shot_faces, orig_w, orig_h, cam_region):
    """
    shot_faces: list[frame] of list[(cx,cy,fw,fh)] (ALL faces) for this shot.
    Priority: a dominant BIG face -> talking head; else if the persistent webcam
    is present this shot -> split; else a mid centred face -> head; else gameplay.
    """
    n = len(shot_faces)
    if n == 0:
        return "PURE_GAMEPLAY", None

    # 1) dominant full-screen face (they cut to the streamer) -> talking head
    big = [max(ff, key=lambda p: p[2]*p[3]) for ff in shot_faces if ff
           and max(ff, key=lambda p: p[2]*p[3])[3] / orig_h >= BIG_FACE_RATIO]
    if len(big) / n >= 0.5:
        return "TALKING_HEAD", _median_face(big)

    # 2) the persistent webcam is visible this shot -> split
    if cam_region is not None:
        hits = []
        for ff in shot_faces:
            for p in ff:
                if math.hypot(p[0]-cam_region[0], p[1]-cam_region[1]) < 0.15 * orig_w:
                    hits.append(p); break
        if len(hits) / n >= 0.5:
            return "CAM_PLUS_GAME", _median_face(hits)

    # 3) a mid-size centred face still reads as a head
    mids = [max(ff, key=lambda p: p[2]*p[3]) for ff in shot_faces if ff]
    if mids:
        mf = _median_face(mids)
        if mf[3] / orig_h >= BIG_FACE_RATIO * 0.7:
            return "TALKING_HEAD", mf
    return "PURE_GAMEPLAY", None


# ── per-mode crop/filter builders (constant geometry per shot) ───────────────

def vf_talking_head(face, orig_w, orig_h):
    cx, cy, fw, fh = face
    crop_h = min(max(fh / TH_FACE_FILL, orig_h * TH_ZOOM_MIN_H), orig_h)
    crop_w = crop_h * 9 / 16
    if crop_w > orig_w:
        crop_w, crop_h = orig_w, orig_w * 16 / 9
    cw, ch = even(crop_w), even(crop_h)
    x = max(0, min(cx - cw / 2, orig_w - cw))
    y = max(0, min((cy - ch * TH_HEADROOM) - ch / 2, orig_h - ch))
    return (f"crop={cw}:{ch}:{even(x)}:{even(y)},"
            f"scale={TARGET_W}:{TARGET_H}:flags=lanczos,setsar=1")


def vf_pure_gameplay(orig_w, orig_h):
    return (f"crop=ih*9/16:ih:(iw-ih*9/16)/2:0,"
            f"scale={TARGET_W}:{TARGET_H}:flags=lanczos,setsar=1")


def vf_split(face, orig_w, orig_h):
    cx, cy, fw, fh = face
    # facecam crop (top)
    panel_ar = TARGET_W / FACECAM_H
    fch = min(fh * FC_EXPAND_H, orig_h)
    fcw = min(fch * panel_ar, orig_w)
    fx = max(0, min(cx - fcw / 2, orig_w - fcw))
    fy = max(0, min(cy - fch * FC_HEADROOM, orig_h - fch))
    # gameplay crop (bottom) — centre, shifted away from the cam corner
    gar = TARGET_W / GAMEPLAY_H
    gh = orig_h
    gw = gh * gar
    if gw > orig_w:
        gw, gh = orig_w, orig_w / gar
    gx = (orig_w - gw) / 2
    if cx < orig_w / 2:
        gx = min(orig_w - gw, gx + gw * 0.15)
    else:
        gx = max(0, gx - gw * 0.15)
    gy = (orig_h - gh) / 2
    top = (f"[0:v]crop={even(fcw)}:{even(fch)}:{even(fx)}:{even(fy)},"
           f"scale={TARGET_W}:{FACECAM_H}:force_original_aspect_ratio=increase,"
           f"crop={TARGET_W}:{FACECAM_H},setsar=1[top]")
    bot = (f"[0:v]crop={even(gw)}:{even(gh)}:{even(gx)}:{even(gy)},"
           f"scale={TARGET_W}:{GAMEPLAY_H}:force_original_aspect_ratio=increase,"
           f"crop={TARGET_W}:{GAMEPLAY_H},setsar=1[bot]")
    return f"{top};{bot};[top][bot]vstack=inputs=2[v]"


def render_shot(render_src, render_fps, t0, t1, mode, face, orig_w, orig_h, piece):
    # Render the final pixels from the original full-fps source (not the 25fps
    # analysis copy) so 60fps gameplay stays smooth.
    # asetpts + aresample keep audio aligned to the filtered video (prevents lip delay).
    AF = '-af "asetpts=PTS-STARTPTS,aresample=async=1:first_pts=0"'
    if mode == "CAM_PLUS_GAME":
        fc = vf_split(face, orig_w, orig_h)
        cmd = (f'ffmpeg -y -ss {t0:.3f} -to {t1:.3f} -i "{render_src}" '
               f'-filter_complex "{fc}" -map "[v]" -map 0:a? {AF} '
               f'-c:v libx264 -preset fast -crf 18 -pix_fmt yuv420p '
               f'-c:a aac -b:a 192k -r {render_fps} -movflags +faststart "{piece}"')
    else:
        vf = vf_talking_head(face, orig_w, orig_h) if mode == "TALKING_HEAD" \
            else vf_pure_gameplay(orig_w, orig_h)
        cmd = (f'ffmpeg -y -ss {t0:.3f} -to {t1:.3f} -i "{render_src}" -vf "setpts=PTS-STARTPTS,{vf}" {AF} '
               f'-c:v libx264 -preset fast -crf 18 -pix_fmt yuv420p '
               f'-c:a aac -b:a 192k -r {render_fps} -movflags +faststart "{piece}"')
    r = subprocess.run(cmd, shell=True, stdout=subprocess.DEVNULL,
                       stderr=subprocess.PIPE, timeout=600)
    ok = piece.exists() and piece.stat().st_size > 1000
    if not ok:
        print(f"[render] {mode} shot failed: "
              f"{r.stderr.decode(errors='ignore')[-300:]}", flush=True)
    return ok


def center_fallback(src, out):
    print("[fallback] centre crop", flush=True)
    _run(f'ffmpeg -y -i "{src}" '
         f'-vf "crop=ih*9/16:ih:(iw-ih*9/16)/2:0,scale={TARGET_W}:{TARGET_H}:flags=lanczos" '
         f'-c:v libx264 -preset fast -crf 20 -pix_fmt yuv420p -c:a aac -b:a 192k '
         f'-movflags +faststart "{out}"')
    if not Path(out).exists() or Path(out).stat().st_size < 1000:
        shutil.copyfile(str(src), str(out))


def gaming_adaptive(src_video, out_path, start=0.0, end=0.0):
    work = Path(out_path).parent / f"_ga_{Path(out_path).stem}"
    if work.exists():
        shutil.rmtree(work, ignore_errors=True)
    work.mkdir(parents=True, exist_ok=True)
    try:
        print(">>> GAMING ADAPTIVE (per-shot layout)", flush=True)
        avi = work / "clip.mp4"
        ss = f"-ss {start} " if start and start > 0 else ""
        to = f"-to {end} "   if end   and end   > 0 else ""
        _run(f'ffmpeg -y {ss}{to}-i "{src_video}" -r 25 -c:v libx264 '
             f'-preset ultrafast -crf 20 -c:a aac "{avi}"')
        if not avi.exists():
            raise RuntimeError("normalise failed")

        cap = cv2.VideoCapture(str(avi))
        orig_w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
        orig_h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
        dur = cap.get(cv2.CAP_PROP_FRAME_COUNT) / (cap.get(cv2.CAP_PROP_FPS) or 25)
        cap.release()
        # native fps of the ORIGINAL source -> render the final at this (keep 60fps)
        capf = cv2.VideoCapture(str(src_video))
        src_fps = capf.get(cv2.CAP_PROP_FPS) or 30.0
        capf.release()
        if not (1.0 < src_fps <= 121.0):
            src_fps = 30.0
        print(f"    {orig_w}x{orig_h}, {dur:.1f}s | render @ {src_fps:.0f}fps", flush=True)

        # detection frames @ DET_FPS
        fdir = work / "frames"; fdir.mkdir(exist_ok=True)
        # normalise detection frames to 720p so small corner webcams are detectable
        _run(f'ffmpeg -y -i "{avi}" -vf "fps={DET_FPS},scale=-2:720" -qscale:v 3 "{fdir / "%05d.jpg"}"')
        frames = sorted(glob.glob(str(fdir / "*.jpg")))
        frames_faces = detect_faces(frames, orig_w, orig_h)   # all faces per frame (orig coords)

        # scenes (seconds)
        try:
            scenes = detect(str(avi), ContentDetector(threshold=27.0))
            shots = [(s[0].get_seconds(), s[1].get_seconds()) for s in scenes]
        except Exception:
            shots = []
        if not shots:
            shots = [(0.0, dur)]
        print(f"    {len(shots)} shot(s)", flush=True)

        # ── Light-ASD: only a face whose lips SYNC with the audio is a real
        #    talking person. This rejects the in-game avatar (looks like a face
        #    but never talks) so we never split gameplay-with-gameplay. ──
        asd = load_asd()
        wav_path = work / "audio.wav"
        _run(f'ffmpeg -y -i "{avi}" -ac 1 -ar 16000 -vn "{wav_path}"')
        full_audio = wavfile.read(str(wav_path))[1] if wav_path.exists() else np.zeros(1)

        cam_region, best = None, TALK_SCORE_MIN
        for region, cov in persistent_clusters(frames_faces, orig_w, orig_h):
            gray = face_clip_gray(avi, region, 0.0, dur, work, orig_w, orig_h)
            sc = asd_score(asd, gray, full_audio)
            print(f"    cam candidate cov={cov:.2f} talk_score={sc:+.2f}", flush=True)
            if sc > best:
                best, cam_region = sc, region
        print(f"    talking webcam: {'YES' if cam_region else 'no'} "
              f"(best score {best:+.2f})", flush=True)

        pieces = []
        for i, (t0, t1) in enumerate(shots):
            a = int(math.floor(t0 * DET_FPS))
            b = max(a + 1, int(math.ceil(t1 * DET_FPS)))
            mode, face = classify_shot(frames_faces[a:b], orig_w, orig_h, cam_region)
            # talking-head/split need a face; if missing, demote to gameplay
            if mode in ("TALKING_HEAD", "CAM_PLUS_GAME") and face is None:
                mode = "PURE_GAMEPLAY"
            # ASD-gate a full-screen face: if it's NOT talking (e.g. a static
            # avatar shown big), it's not the speaker -> show gameplay instead.
            if mode == "TALKING_HEAD":
                seg_audio = full_audio[int(t0*16000):int(t1*16000)]
                gray = face_clip_gray(avi, face, t0, t1, work, orig_w, orig_h)
                if asd_score(asd, gray, seg_audio) <= TALK_SCORE_MIN:
                    mode = "PURE_GAMEPLAY"
            print(f"    shot {i} [{t0:5.1f}-{t1:5.1f}s] -> {mode}", flush=True)
            piece = work / f"shot_{i:04d}.mp4"
            if render_shot(src_video, src_fps, start + t0, start + t1,
                           mode, face, orig_w, orig_h, piece):
                pieces.append(piece)

        if not pieces:
            raise RuntimeError("no shots rendered")

        if len(pieces) == 1:
            shutil.copyfile(str(pieces[0]), str(out_path))
        else:
            lst = work / "concat.txt"
            lst.write_text("".join(f"file '{p.as_posix()}'\n" for p in pieces))
            r = subprocess.run(
                f'ffmpeg -y -f concat -safe 0 -i "{lst}" -c copy '
                f'-movflags +faststart "{out_path}"',
                shell=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=600)
            if not Path(out_path).exists() or Path(out_path).stat().st_size < 1000:
                subprocess.run(
                    f'ffmpeg -y -f concat -safe 0 -i "{lst}" '
                    f'-c:v libx264 -preset fast -crf 18 -pix_fmt yuv420p -c:a aac '
                    f'-movflags +faststart "{out_path}"',
                    shell=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=600)

        if not Path(out_path).exists() or Path(out_path).stat().st_size < 1000:
            raise RuntimeError("no output")
        print(f"[OK] {out_path}", flush=True)
    except Exception as exc:
        print(f"[ERROR] gaming_adaptive failed: {exc}", flush=True)
        traceback.print_exc()
        try:
            center_fallback(str(src_video), str(out_path))
        except Exception:
            shutil.copyfile(str(src_video), str(out_path))
    finally:
        os.chdir(_PREV_CWD)
        shutil.rmtree(work, ignore_errors=True)


def main():
    if len(sys.argv) < 3:
        print("Usage: python gaming_adaptive.py <input> <output> [start] [end]", flush=True)
        sys.exit(1)
    inp = Path(sys.argv[1]).resolve()
    out = Path(sys.argv[2]).resolve()
    s = float(sys.argv[3]) if len(sys.argv) > 3 else 0.0
    e = float(sys.argv[4]) if len(sys.argv) > 4 else 0.0
    if not inp.exists():
        print(f"[FATAL] input not found: {inp}", flush=True)
        sys.exit(1)
    out.parent.mkdir(parents=True, exist_ok=True)
    gaming_adaptive(str(inp), str(out), s, e)
    if not out.exists() or out.stat().st_size < 1000:
        print("[FATAL] no output", flush=True)
        sys.exit(1)
    print(f"[DONE] {out} ({out.stat().st_size} bytes)", flush=True)
    sys.exit(0)


if __name__ == "__main__":
    main()

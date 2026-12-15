"""
autoframe.py  —  CapCut-style auto-reframe (9:16) driven by audio-visual
Active Speaker Detection (Light-ASD).

WHY THIS EXISTS
---------------
The old smart_crop guessed "who is talking" from mouth-opening *variance* — a
purely visual signal that fails constantly (reactions, chewing, two faces on
screen). This rebuild uses Light-ASD, which correlates the AUDIO waveform with
each face's lip motion. That is the actual technique CapCut/Opus use, and it is
why the camera locks to whoever is *really* speaking.

PIPELINE
--------
  1. Normalise video to 25fps + extract 16kHz mono audio + frames
  2. Scene detection            (PySceneDetect)           -> hard-cut points
  3. Face detection             (S3FD, CPU)               -> boxes per frame
                                (shots with no face get a second look at 0.5x)
  4. Face tracking              (IoU, per scene)          -> stable face tracks
  5. Active Speaker Detection   (Light-ASD, CPU)          -> talking score / track / frame
  6. CINEMATIC PLANNER (new)    pick active speaker per frame, build
     (scene x speaker) segments; within each segment the camera FOLLOWS the
     speaker (deadzone hold + 1€-smoothed pan + edge clamp so he is ALWAYS in
     frame); HARD-CUT between segments on shot/speaker change. With no
     confident speaker: one person on screen -> frame them; several -> frame
     the group; nobody usable (or a full-stage wide shot) -> FIT: the whole
     shot over a blurred copy of itself
  7. Render each segment (sendcmd per-frame pan) -> concat -> 1080x1920 mp4

Camera style: FOLLOW-CAM (tripod hold while still, smooth pan when he moves,
never lets the speaker leave frame) + hard cuts on shot/speaker change.

Usage:
    python autoframe.py <input_video> <output_video> [start_sec] [end_sec]
"""

import sys, os, glob, json, subprocess, math, time, shutil, warnings, traceback
from pathlib import Path

import numpy as np
import cv2
import torch

from live_view import show as live   # the app's editor desk: what it's looking at right now

warnings.filterwarnings("ignore")

# ── Locate + import the vendored Light-ASD package ──────────────────────────
_ROOT      = Path(__file__).resolve().parent.parent   # repo root (this file lives in reframe/)
_VENDOR    = _ROOT / "vendor_lightasd"
_ASD_MODEL = str(_VENDOR / "weight" / "finetuning_TalkSet.model")

if not _VENDOR.exists():
    print(f"[FATAL] vendor_lightasd not found at {_VENDOR}", flush=True)
    sys.exit(1)

# The vendor code uses cwd-relative weight paths + `from model... import` /
# `from ASD import`. So we add it to sys.path AND chdir into it for model init.
sys.path.insert(0, str(_VENDOR))
_PREV_CWD = os.getcwd()
os.chdir(str(_VENDOR))

from scenedetect import detect, ContentDetector            # noqa: E402
import python_speech_features                               # noqa: E402
from scipy import signal                                    # noqa: E402
from scipy.interpolate import interp1d                      # noqa: E402
from scipy.ndimage import gaussian_filter1d                 # noqa: E402
from scipy.io import wavfile                                # noqa: E402

from model.faceDetector.s3fd import S3FD                    # noqa: E402
from ASD import ASD                                         # noqa: E402

os.chdir(_PREV_CWD)

DEVICE = os.environ.get("AUTOFRAME_DEVICE", "cpu")   # "mps" = Mac GPU
FPS    = 25  # we force the analysis stream to 25fps (Light-ASD was trained at 25)

# ── Tunables ────────────────────────────────────────────────────────────────
FACE_DET_SCALE   = 0.25     # S3FD runs on a 0.25x downscaled frame (fast)
FACE_CONF        = 0.9
DETECT_STEP      = 4        # only run S3FD every Nth frame (~Nx faster); the IoU
                            # tracker interpolates the gaps. Faces barely move in
                            # 4 frames (~0.16s @25fps), so quality loss is negligible.
MAX_RENDER_FPS   = 30       # cap output fps — 60fps doubles encode time for no real
                            # gain on talking-head content.
MIN_TRACK        = 12       # min frames for a face track to count
NUM_FAILED_DET   = 12       # allowed missed detections before a track breaks
MIN_FACE_SIZE    = 1
SECOND_LOOK_SCALE = 0.5     # shots where the 0.25x pass found nobody get re-checked here.
                            # Measured on a TED wide shot: 0.25x misses 5-8%-of-height faces,
                            # 0.5x finds them at ~0.3s/frame; full size only adds faces under
                            # 5% (too small to crop on anyway) at 1-3s/frame.
ASD_CROP_SCALE   = 0.40     # face-clip padding fed to Light-ASD
ASD_DURATIONS    = [1, 1, 2, 3]   # multi-window ASD averaging (CPU-trimmed)

# Active-speaker planner
SCORE_SMOOTH     = 7        # frames of moving-average on talking score
TALK_THRESH      = 0.0      # Light-ASD: score >= 0 == speaking
STRONG_TALK_THRESH = 1.0    # strong audio/lip sync can override relative-size gate
# A lazy camera: 0.3s / 0.5s / 0.7s here made it chase every "yeah" and pause, which
# on busy clips meant a new framing every second or two.
SWITCH_HOLD      = 50       # 2s: a new speaker must lead this long before we cut to them. The cut
                            # is then backdated to when they started, so it isn't 2s late.
MIN_SEG_FRAMES   = 50       # framings shorter than 2s inside a shot get merged away
SILENCE_HOLD     = 50       # hold last confirmed speaker through pauses of up to 2s

# Auto layout (--auto): one look for the whole clip. A calm clip keeps the speaker crop;
# a busy one (camera moving under us, or the crop would keep jumping) is shown whole
# over blur instead. Never both in one clip. Measured: see calm_check().
AUTO_MAX_CAMERA  = 0.12     # source camera pan speed, frame widths/s (75th percentile)
AUTO_MAX_MOVES   = 1.5      # reframes inside shots per 10s, after the lazy camera
AUTO_MAX_FIT     = 0.15     # share of the clip that would be whole-shot anyway
CAMERA_JUMP_WINDOW = 8      # inspect short windows for tracker handoff / impossible travel
CAMERA_JUMP_X_RATIO = 0.24  # hard-cut instead of visibly crossing >24% of frame width
CAMERA_JUMP_FACE_MULT = 2.8 # movement over this many face widths is suspicious

# Crowd rejection: a face can only be the ACTIVE SPEAKER if it is large enough.
# The real speaker is the subject the director framed (biggest face); crowd /
# audience faces are tiny. This stops the camera locking onto a random face in
# the background that the ASD model briefly mis-scores as "talking".
SPEAKER_REL_SIZE   = 0.35  # reject tiny crowd faces without excluding a smaller real speaker
SPEAKER_MIN_H_RATIO = 0.05 # AND at least 5% of frame height (absolute floor). Also the
                           # wide-shot line: a subject smaller than this is shown whole (FIT)
                           # instead of cropped, because a 9:16 crop of him is a blurry dot.

# When nobody is confidently talking: one person on screen -> frame them; several ->
# frame the group if they fit in one 9:16 crop, else show the whole shot.
GROUP            = "group"  # timeline marker for "several people, nobody clearly talking"
SUBJECT_REL_SIZE = 0.70     # who counts as "on screen" for that choice: faces at least this
                            # share of the biggest. Co-hosts are similar sizes; a half-lit
                            # audience member at the frame edge measured 0.55-0.64.
GROUP_MARGIN     = 1.25     # group crop must be this much wider than the faces' span
FIT_BLUR         = 40       # background blur for the whole-shot layout (same as blurred_fill.py)


# Crop geometry (9:16)
TARGET_H = int(os.environ.get("OUTPUT_HEIGHT", "1920"))
TARGET_W = int(round(TARGET_H * 9 / 16)) // 2 * 2
FACE_FILL_RATIO  = 0.34     # face height should be ~34% of crop height
ZOOM_MIN_H_RATIO = 0.55     # never crop tighter than 55% of source height
HEADROOM_RATIO   = 0.06     # nudge crop up so eyes sit above centre

# Intra-shot FOLLOW (so the speaker is ALWAYS in frame, never drifts out).
# Camera holds still while the face stays inside the deadzone, then pans to
# follow; the pan is smoothed with past AND future frames (zero lag), and a final
# hard rule keeps the whole head inside the crop on every frame.
DEADZONE_X_RATIO = 0.14     # hold still while face within +-14% of crop width of centre
                            # (shrinks with speed, and never exceeds the head's slack)
DEADZONE_Y_RATIO = 0.18     # vertical deadzone (looser; heads bob more than they travel)
SPEED_REF_RATIO  = 0.01     # at this speed (1% of crop width per frame) the deadzone halves
POS_SMOOTH_K     = 7        # median-filter window on face position (kills detector jitter
                            # WITHOUT reducing real follow — this is the anti-wobble fix)
PATH_SIGMA       = 5        # look-ahead smoothing of the camera path, in frames (0.2s)
HEAD_MARGIN      = 0.35     # head room beyond the face box, as a share of face width
                            # (matches check_framing.py)


def _run(cmd, timeout=900):
    return subprocess.run(cmd, shell=True, stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL, timeout=timeout)


def even(v):
    v = int(round(v))
    return v - (v % 2)


# ════════════════════════════════════════════════════════════════════════════
#  STEP 1-4 : preprocessing (normalise / scene / face / track)
# ════════════════════════════════════════════════════════════════════════════

def preprocess(src_video, work, start, end):
    """Normalise to 25fps avi, extract audio + frames. Returns (avi, wav, frames[])."""
    avi = work / "video.avi"
    wav = work / "audio.wav"
    frames_dir = work / "frames"
    frames_dir.mkdir(parents=True, exist_ok=True)

    ss = f"-ss {start} " if start and start > 0 else ""
    to = f"-to {end} "   if end   and end   > 0 else ""
    # qscale 2 = visually lossless; force 25fps so frame idx <-> Light-ASD align
    _run(f'ffmpeg -y {ss}{to}-i "{src_video}" -qscale:v 2 -async 1 -r {FPS} "{avi}"')
    if not avi.exists():
        raise RuntimeError("ffmpeg failed to normalise input video")

    _run(f'ffmpeg -y -i "{avi}" -qscale:a 0 -ac 1 -vn -ar 16000 "{wav}"')
    # passthrough = one image per decoded frame. The AVI's timestamps have a gap
    # after frame 0, and the default (timestamp-based) mode filled it with a
    # duplicate, so every analysed frame sat one frame (40ms) behind the render.
    _run(f'ffmpeg -y -i "{avi}" -qscale:v 2 -fps_mode passthrough -f image2 "{frames_dir / "%06d.jpg"}"')

    frames = sorted(glob.glob(str(frames_dir / "*.jpg")))
    if not frames:
        raise RuntimeError("ffmpeg produced no frames")
    return avi, wav, frames


def _snap_cut(frames, cut, reach=2):
    """
    Move a detected cut to the frame where the picture actually changes. The
    detector's frame numbers came out one late on a real TED clip, so the first
    frame of every new shot was rendered with the previous shot's crop.
    """
    def small(i):
        return cv2.resize(cv2.imread(frames[i]), (64, 36)).astype(np.float32)
    best, best_diff = cut, -1.0
    for c in range(max(1, cut - reach), min(len(frames) - 1, cut + reach) + 1):
        diff = float(np.abs(small(c) - small(c - 1)).mean())
        if diff > best_diff:
            best, best_diff = c, diff
    return best


def detect_scenes(avi, frames):
    """Return list of (start_frame, end_frame) shots."""
    n_frames = len(frames)
    try:
        scenes = detect(str(avi), ContentDetector(threshold=27.0))
        shots = [(s[0].get_frames(), s[1].get_frames()) for s in scenes]
    except Exception as e:
        print(f"[scene] detection failed ({e}); treating as single shot", flush=True)
        shots = []
    if len(shots) > 1:
        cuts = [_snap_cut(frames, b) for _, b in shots[:-1]]
        shots = list(zip([0] + cuts, cuts + [n_frames]))
    if not shots:
        shots = [(0, n_frames)]
    # clamp, and make the shots cover every frame (the detector can stop a frame
    # short, and an uncovered tail frame used to become its own one-frame shot)
    shots = [(max(0, a), min(b, n_frames)) for a, b in shots]
    shots[0] = (0, shots[0][1])
    shots[-1] = (shots[-1][0], n_frames)
    return shots


def detect_faces(det, frames):
    """S3FD on every frame. Returns list[frame] -> list[{frame,bbox,conf}]."""
    dets = []
    t0 = time.time()
    for fidx, fname in enumerate(frames):
        # Only run the (slow) detector every DETECT_STEP frames; the tracker
        # bridges + interpolates the skipped frames. ~DETECT_STEP x faster.
        if fidx % DETECT_STEP != 0:
            dets.append([])
            continue
        img = cv2.imread(fname)
        if img is None:
            dets.append([])
            continue
        rgb = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
        bboxes = det.detect_faces(rgb, conf_th=FACE_CONF, scales=[FACE_DET_SCALE])
        dets.append([{"frame": fidx, "bbox": b[:-1].tolist(), "conf": float(b[-1])}
                     for b in bboxes])
        live(img, f"Finding faces · {fidx * 100 // max(1, len(frames))}%", [b[:4] for b in bboxes])
        if fidx % 150 == 0:
            print(f"[face] {fidx}/{len(frames)} frames "
                  f"({(time.time()-t0):.0f}s)", flush=True)
    return dets


def second_look(det, frames, dets, shots):
    """
    Re-detect at SECOND_LOOK_SCALE in every shot where the fast pass found nobody.
    Wide shots shrink faces below what the 0.25x pass can see; only those shots
    pay for the bigger scan. Updates dets in place.
    """
    for a, b in shots:
        if b - a < MIN_TRACK or any(dets[f] for f in range(a, b)):
            continue
        t0, found = time.time(), 0
        for fidx in range(a, b, DETECT_STEP):
            img = cv2.imread(frames[fidx])
            if img is None:
                continue
            rgb = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
            bboxes = det.detect_faces(rgb, conf_th=FACE_CONF, scales=[SECOND_LOOK_SCALE])
            dets[fidx] = [{"frame": fidx, "bbox": bb[:-1].tolist(), "conf": float(bb[-1])}
                          for bb in bboxes]
            found += len(bboxes)
        print(f"[face] second look {a/FPS:.1f}s-{b/FPS:.1f}s at {SECOND_LOOK_SCALE}x: "
              f"{found} detection(s) ({time.time()-t0:.0f}s)", flush=True)


def _iou(a, b):
    xA, yA = max(a[0], b[0]), max(a[1], b[1])
    xB, yB = min(a[2], b[2]), min(a[3], b[3])
    inter = max(0, xB - xA) * max(0, yB - yA)
    if inter == 0:
        return 0.0
    areaA = (a[2]-a[0]) * (a[3]-a[1])
    areaB = (b[2]-b[0]) * (b[3]-b[1])
    return inter / (areaA + areaB - inter)


def _same_face(a, b):
    """
    Is box b the same face as box a from a few frames earlier? Detection only
    runs every DETECT_STEP frames, so a walking speaker moves far enough between
    checks to drop below 0.5 IoU; a nearby centre at a similar size also counts.
    Two different people sit well over a face-width apart, so they never link.
    """
    if _iou(a, b) > 0.5:
        return True
    size_a = max(a[2] - a[0], a[3] - a[1])
    size_b = max(b[2] - b[0], b[3] - b[1])
    if not 0.75 <= size_b / max(size_a, 1e-6) <= 1.33:
        return False
    dx = (a[0] + a[2] - b[0] - b[2]) / 2
    dy = (a[1] + a[3] - b[1] - b[3]) / 2
    return math.hypot(dx, dy) < 0.6 * max(size_a, size_b)


def track_faces(scene_faces):
    """Face tracker within one shot. Returns list of {frame[], bbox[]} (interpolated)."""
    tracks = []
    while True:
        track = []
        for frame_faces in scene_faces:
            for face in frame_faces:
                if not track:
                    track.append(face); frame_faces.remove(face)
                elif face["frame"] - track[-1]["frame"] <= NUM_FAILED_DET:
                    if _same_face(track[-1]["bbox"], face["bbox"]):
                        track.append(face); frame_faces.remove(face)
                        continue
                else:
                    break
        if not track:
            break
        # MIN_TRACK is in frames; with DETECT_STEP a track holds only every Nth
        # frame, so counting detections made the minimum ~2s and dropped short shots.
        if track[-1]["frame"] - track[0]["frame"] + 1 <= MIN_TRACK:
            continue
        frame_num = np.array([f["frame"] for f in track])
        bboxes    = np.array([f["bbox"] for f in track])
        frame_i   = np.arange(frame_num[0], frame_num[-1] + 1)
        bb_i = np.stack([interp1d(frame_num, bboxes[:, j])(frame_i)
                         for j in range(4)], axis=1)
        if max(np.mean(bb_i[:, 2]-bb_i[:, 0]),
               np.mean(bb_i[:, 3]-bb_i[:, 1])) > MIN_FACE_SIZE:
            tracks.append({"frame": frame_i, "bbox": bb_i})
    return tracks


def split_camera_jump_segments(segments, geo, orig_w):
    """
    Split a speaker segment when one face track suddenly travels an implausible
    distance. This usually means the tracker handed off between two people.
    Rendering the split as separate pieces makes it an instant cut instead of
    an embarrassing pan across the room.
    """
    result = []
    for seg in segments:
        ti = seg["track"]
        if ti is None or seg["end"] - seg["start"] <= CAMERA_JUMP_WINDOW:
            result.append(seg)
            continue

        cuts = []
        track_geo = geo.get(ti, {})
        for f in range(seg["start"] + CAMERA_JUMP_WINDOW, seg["end"]):
            before = track_geo.get(f - CAMERA_JUMP_WINDOW)
            after = track_geo.get(f)
            if before is None or after is None:
                continue
            dx = abs(after[0] - before[0])
            face_w = max(before[3], after[3], 1.0)
            if dx > max(orig_w * CAMERA_JUMP_X_RATIO, face_w * CAMERA_JUMP_FACE_MULT):
                if not cuts or f - cuts[-1] >= MIN_SEG_FRAMES:
                    cuts.append(f)

        start = seg["start"]
        for cut in cuts:
            result.append({"start": start, "end": cut, "track": ti,
                           "cut_reason": "suspicious_track_travel"})
            start = cut
        result.append({"start": start, "end": seg["end"], "track": ti,
                       **({"cut_reason": "suspicious_track_travel"} if cuts else {})})
    return result


# ════════════════════════════════════════════════════════════════════════════
#  STEP 5 : Active Speaker Detection (Light-ASD)
# ════════════════════════════════════════════════════════════════════════════

def crop_face_clip(track, frames, wav, out_base):
    """Crop a stabilised 224x224 face video + matching audio for one track."""
    dets = {"x": [], "y": [], "s": []}
    for det in track["bbox"]:
        dets["s"].append(max(det[3]-det[1], det[2]-det[0]) / 2)
        dets["y"].append((det[1]+det[3]) / 2)
        dets["x"].append((det[0]+det[2]) / 2)
    dets["s"] = signal.medfilt(dets["s"], 13)
    dets["x"] = signal.medfilt(dets["x"], 13)
    dets["y"] = signal.medfilt(dets["y"], 13)

    avi_t = out_base + "t.avi"
    vout = cv2.VideoWriter(avi_t, cv2.VideoWriter_fourcc(*"XVID"), FPS, (224, 224))
    for fi, frame in enumerate(track["frame"]):
        cs = ASD_CROP_SCALE
        bs = dets["s"][fi]
        bsi = int(bs * (1 + 2 * cs))
        img = cv2.imread(frames[int(frame)])
        img = np.pad(img, ((bsi, bsi), (bsi, bsi), (0, 0)), "constant",
                     constant_values=(110, 110))
        my = dets["y"][fi] + bsi
        mx = dets["x"][fi] + bsi
        face = img[int(my-bs):int(my+bs*(1+2*cs)),
                   int(mx-bs*(1+cs)):int(mx+bs*(1+cs))]
        vout.write(cv2.resize(face, (224, 224)))
    vout.release()

    wav_t = out_base + ".wav"
    a0 = track["frame"][0] / FPS
    a1 = (track["frame"][-1] + 1) / FPS
    _run(f'ffmpeg -y -i "{wav}" -ac 1 -vn -acodec pcm_s16le -ar 16000 '
         f'-ss {a0:.3f} -to {a1:.3f} "{wav_t}"')
    _run(f'ffmpeg -y -i "{avi_t}" -i "{wav_t}" -c:v copy -c:a copy "{out_base}.avi"')
    try: os.remove(avi_t)
    except OSError: pass
    return {"track": track, "proc": dets}


def score_tracks(asd, crop_bases):
    """Run Light-ASD on each face clip -> per-frame talking score list."""
    all_scores = []
    for base in crop_bases:
        _, audio = wavfile.read(base + ".wav")
        audio_feat = python_speech_features.mfcc(audio, 16000, numcep=13,
                                                 winlen=0.025, winstep=0.010)
        vcap = cv2.VideoCapture(base + ".avi")
        vfeat = []
        while vcap.isOpened():
            ok, fr = vcap.read()
            if not ok:
                break
            g = cv2.cvtColor(fr, cv2.COLOR_BGR2GRAY)
            g = cv2.resize(g, (224, 224))
            g = g[56:168, 56:168]  # centre 112x112
            vfeat.append(g)
        vcap.release()
        vfeat = np.array(vfeat)
        if len(vfeat) == 0:
            all_scores.append(np.array([0.0]))
            continue

        length = min((audio_feat.shape[0] - audio_feat.shape[0] % 4) / 100,
                     vfeat.shape[0])
        length = max(length, 1.0 / FPS)
        audio_feat = audio_feat[:int(round(length * 100)), :]
        vfeat      = vfeat[:int(round(length * FPS)), :, :]

        passes = []
        for dur in ASD_DURATIONS:
            batches = int(math.ceil(length / dur))
            scores = []
            with torch.no_grad():
                for i in range(batches):
                    a = torch.FloatTensor(
                        audio_feat[i*dur*100:(i+1)*dur*100, :]).unsqueeze(0).to(DEVICE)
                    v = torch.FloatTensor(
                        vfeat[i*dur*FPS:(i+1)*dur*FPS, :, :]).unsqueeze(0).to(DEVICE)
                    if a.shape[1] == 0 or v.shape[1] == 0:
                        continue
                    eA = asd.model.forward_audio_frontend(a)
                    eV = asd.model.forward_visual_frontend(v)
                    out = asd.model.forward_audio_visual_backend(eA, eV)
                    scores.extend(asd.lossAV.forward(out, labels=None))
            passes.append(scores)
        # average the passes (trim to common length)
        m = min(len(p) for p in passes) if passes else 0
        if m == 0:
            all_scores.append(np.array([0.0]))
        else:
            arr = np.array([p[:m] for p in passes], dtype=float)
            all_scores.append(np.round(np.mean(arr, axis=0), 2))
    return all_scores


# ════════════════════════════════════════════════════════════════════════════
#  STEP 6 : CINEMATIC PLANNER  (the heart of the rebuild)
# ════════════════════════════════════════════════════════════════════════════

def build_speaker_timeline(tracks, scores, shots, n_frames, orig_h):
    """
    For every frame decide which track is the active speaker, then cut the
    timeline into (shot x speaker) segments with hysteresis + min-length merge.
    Returns: list of segments {start, end, track_idx|None}
             plus per-frame face geometry lookup geo[track_idx][frame] = (cx,cy,fh,fw)
    """
    # smoothed score + geometry per track, indexed by absolute frame
    score_by_frame = {}      # track_idx -> {frame: score}
    geo = {}                 # track_idx -> {frame: (cx,cy,fh,fw)}
    for ti, (trk, sc) in enumerate(zip(tracks, scores)):
        frames = trk["track"]["frame"]
        sm = np.array(sc, dtype=float)
        # moving-average smoothing
        if len(sm) >= 3:
            k = SCORE_SMOOTH
            pad = np.pad(sm, (k//2, k//2), mode="edge")
            sm = np.convolve(pad, np.ones(k)/k, mode="valid")[:len(frames)]
        score_by_frame[ti] = {}
        geo[ti] = {}
        bb = trk["track"]["bbox"]
        for fi, fr in enumerate(frames):
            fr = int(fr)
            s_val = float(sm[fi]) if fi < len(sm) else 0.0
            score_by_frame[ti][fr] = s_val
            x1, y1, x2, y2 = bb[fi]
            geo[ti][fr] = ((x1+x2)/2, (y1+y2)/2, (y2-y1), (x2-x1))

    # Per-frame raw winner: highest-scoring SPEAKING face, but only among faces
    # big enough to be the real subject (crowd faces are filtered out by size).
    raw = [None] * n_frames
    visible = [[] for _ in range(n_frames)]   # faces big enough to be the subject
    min_abs_h = SPEAKER_MIN_H_RATIO * orig_h
    for f in range(n_frames):
        present = [(ti, score_by_frame[ti][f], geo[ti][f][2])
                   for ti in score_by_frame if f in score_by_frame[ti]]
        if not present:
            continue
        biggest = max(p[2] for p in present)          # tallest face this frame
        size_gate = max(min_abs_h, SPEAKER_REL_SIZE * biggest)
        visible[f] = [ti for ti, _, fh in present
                      if fh >= max(min_abs_h, SUBJECT_REL_SIZE * biggest)]
        best_ti, best_s = None, TALK_THRESH
        for ti, s, fh in present:
            if fh < size_gate and s < STRONG_TALK_THRESH:
                # Small background faces are ignored unless audio/lip sync
                # strongly confirms that this is genuinely the speaker.
                continue
            if s > best_s:
                best_s, best_ti = s, ti
        raw[f] = best_ti

    # map frame -> shot index (hard cut on shot boundary)
    shot_of = np.zeros(n_frames, dtype=int)
    for si, (a, b) in enumerate(shots):
        shot_of[max(0, a):min(b, n_frames)] = si

    # hysteresis: hold current speaker through pauses; only switch after a
    # challenger leads for SWITCH_HOLD consecutive frames
    chosen = [None] * n_frames
    reasons = ["no_candidate"] * n_frames
    current = None
    cand, cand_cnt, cand_start = None, 0, 0
    silence_frames = 0
    for f in range(n_frames):
        if f > 0 and shot_of[f] != shot_of[f - 1]:
            # A hard cut shows new people; never carry the last shot's speaker
            # (or a half-counted challenger) across it.
            current, cand, cand_cnt, silence_frames = None, None, 0, 0
        w = raw[f]
        if w is None:
            silence_frames += 1
            # Hold through a brief natural pause, but do not stare at a silent
            # person indefinitely when ASD has no confident speaker.
            if (silence_frames <= SILENCE_HOLD and current is not None
                    and f in geo.get(current, {})):
                chosen[f] = current
                reasons[f] = "brief_silence_hold"
            elif len(visible[f]) == 1:
                # One person on screen: frame them even without lip-sync
                # confidence. Small faces in wide shots rarely score as talking,
                # and a centre crop cut the only person in half.
                current = visible[f][0]
                chosen[f] = current
                reasons[f] = "lone_person"
            elif visible[f]:
                # Several people, nobody clearly talking: frame the group.
                # Choosing the largest face here made the camera stare at
                # silent listeners.
                current = None
                chosen[f] = GROUP
                reasons[f] = "group_no_confident_speaker"
            else:
                current = None
                chosen[f] = None
                reasons[f] = "no_usable_face"
            cand, cand_cnt = None, 0
            continue
        silence_frames = 0
        if current is None:
            current = w
            reasons[f] = "speaker_acquired"
        elif w != current:
            if w == cand:
                cand_cnt += 1
            else:
                cand, cand_cnt, cand_start = w, 1, f
            if cand_cnt >= SWITCH_HOLD:
                # They've led for 2s straight: cut to them from the frame they started
                # (we have the whole clip, so the camera doesn't have to arrive late).
                for g in range(cand_start, f):
                    chosen[g] = w
                    reasons[g] = "confirmed_switch_backdated"
                current = w; cand, cand_cnt = None, 0
                reasons[f] = "confirmed_switch"
            else:
                reasons[f] = "switch_hysteresis"
        else:
            cand, cand_cnt = None, 0
            reasons[f] = "confirmed_speaker"
        chosen[f] = current

    # segment by (shot, chosen speaker)
    segs = []
    f = 0
    while f < n_frames:
        key = (shot_of[f], chosen[f])
        g = f
        while g < n_frames and (shot_of[g], chosen[g]) == key:
            g += 1
        segs.append({"start": f, "end": g, "track": chosen[f]})
        f = g

    # Never merge across a speaker/neutral boundary. Those boundaries are
    # deliberate hard cuts; erasing one makes the camera visibly travel from
    # the wrong target to the confirmed speaker.
    merged = []
    for seg in segs:
        if (merged and seg["track"] == merged[-1]["track"] and
                shot_of[seg["start"]] == shot_of[merged[-1]["start"]]):
            merged[-1]["end"] = seg["end"]
        else:
            merged.append(seg)
    merged = absorb_blips(merged, shot_of)
    debug_runs = []
    f = 0
    while f < n_frames:
        key = (chosen[f], raw[f], reasons[f])
        g = f + 1
        while g < n_frames and (chosen[g], raw[g], reasons[g]) == key:
            g += 1
        debug_runs.append({
            "start_seconds": round(f / FPS, 3),
            "end_seconds": round(g / FPS, 3),
            "chosen_track": chosen[f],
            "raw_track": raw[f],
            "reason": reasons[f],
        })
        f = g
    return merged, geo, debug_runs


def absorb_blips(segs, shot_of):
    """
    A piece shorter than MIN_SEG_FRAMES inside a shot (a detector dropout, a
    one-frame decision flip) would flash a different framing for a few frames.
    It keeps its neighbour's framing instead. Hard cuts between shots stay.
    """
    out = []
    for seg in segs:
        seg = dict(seg)
        if out and shot_of[seg["start"]] == shot_of[out[-1]["start"]]:
            prev = out[-1]
            if seg["end"] - seg["start"] < MIN_SEG_FRAMES or seg["track"] == prev["track"]:
                prev["end"] = seg["end"]          # blip takes the previous framing
                continue
            if prev["end"] - prev["start"] < MIN_SEG_FRAMES:
                seg["start"] = prev["start"]      # a blip that opened the shot takes this one
                out[-1] = seg
                continue
        out.append(seg)
    return out


def _group_box(geo, f):
    """(cx, cy, face_h, span_w) around every face big enough to matter in frame f, or None."""
    faces = [geo[t][f] for t in geo if f in geo[t]]
    if not faces:
        return None
    biggest = max(p[2] for p in faces)
    faces = [p for p in faces if p[2] >= SUBJECT_REL_SIZE * biggest]
    x1 = min(p[0] - p[3] / 2 for p in faces)
    x2 = max(p[0] + p[3] / 2 for p in faces)
    return ((x1 + x2) / 2, float(np.mean([p[1] for p in faces])), biggest, x2 - x1)


def plan_crop(seg, geo, orig_w, orig_h):
    """
    Plan the crop for one segment.

    Zoom (crop w/h) is held CONSTANT across the segment (changing it per frame
    looks jittery; it only changes on a hard cut). The crop POSITION (x,y) is a
    per-frame path that FOLLOWS the active speaker: it holds still while he stays
    inside a deadzone, smoothly pans (1€ filter) when he moves, and is clamped to
    the source so he can never leave the frame.

    Returns (cw, ch, path) where path is a list of (x, y) per segment frame, or
    None when the segment should show the whole shot instead (FIT): nobody to
    frame, a subject too small to crop on, or a group too wide for one crop.
    """
    ti = seg["track"]
    frames = list(range(seg["start"], seg["end"]))

    # per-frame subject geometry (one face, or the group's bounding box),
    # holding last-known through brief detection gaps
    pts, last = [], None
    for f in frames:
        if ti == GROUP:
            box = _group_box(geo, f)
            if box is not None:
                last = box
        elif ti is not None and f in geo.get(ti, {}):
            last = geo[ti][f]
        pts.append(last)
    valid = [p for p in pts if p is not None]
    if not valid:
        return None

    fh = float(np.median([p[2] for p in valid]))
    if fh < SPEAKER_MIN_H_RATIO * orig_h:
        return None                       # wide shot: a crop would be a blurry dot

    first_valid = valid[0]
    pts = [p if p is not None else first_valid for p in pts]  # backfill leading gap

    # Pre-smooth the face position with a median filter to kill per-frame detector
    # jitter — the main cause of the camera wobbling while the person is still.
    sx_arr = np.array([p[0] for p in pts], dtype=float)
    sy_arr = np.array([p[1] for p in pts], dtype=float)
    if len(sx_arr) >= 5:
        k = min(POS_SMOOTH_K, len(sx_arr) if len(sx_arr) % 2 == 1 else len(sx_arr) - 1)
        if k >= 3:
            sx_arr = signal.medfilt(sx_arr, k)
            sy_arr = signal.medfilt(sy_arr, k)

    # Head room per frame: the face box plus HEAD_MARGIN of its width on each side
    # (hair, the back of the head in profile). For a group, the span plus that
    # margin on the outer faces.
    room = [HEAD_MARGIN * (0.8 * p[2] if ti == GROUP else p[3]) for p in pts]
    head_w = np.array([p[3] + 2 * r for p, r in zip(pts, room)], dtype=float)

    # constant zoom from the segment's median face height, loosened if needed so
    # the head (with its room) fits across the crop
    crop_h = min(max(fh / FACE_FILL_RATIO, orig_h * ZOOM_MIN_H_RATIO,
                     float(np.median(head_w)) * 1.15 * 16 / 9), orig_h)
    if ti == GROUP:
        # widen until everyone fits; if they can't share one 9:16 crop, show the whole shot
        need_w = float(np.median([p[3] for p in valid])) * GROUP_MARGIN
        if need_w > min(orig_w, orig_h * 9 / 16):
            return None
        crop_h = min(max(crop_h, need_w * 16 / 9), orig_h)
    crop_w = crop_h * 9 / 16
    if crop_w > orig_w:                       # source not wide enough -> clamp
        crop_w, crop_h = orig_w, orig_w * 16 / 9
    cw, ch = even(crop_w), even(crop_h)

    # Speed (px/frame) of the smoothed face; a moving subject gets a smaller
    # deadzone so the camera starts following sooner.
    speed = np.abs(np.gradient(sx_arr)) if len(sx_arr) > 1 else np.zeros(len(sx_arr))
    speed = gaussian_filter1d(speed, 3, mode="nearest")
    dz_y = ch * DEADZONE_Y_RATIO

    # 1) Deadzone pass -> target crop centre (tripod feel while he stands still).
    # The deadzone may never exceed the head's slack inside the crop, or the camera
    # "holds still" while his head is already past the edge (close-ups have ~4% slack).
    ccx = float(sx_arr[0])
    ccy = float(sy_arr[0]) - ch * HEADROOM_RATIO
    xs, ys = [], []
    for i in range(len(pts)):
        cx, cy = float(sx_arr[i]), float(sy_arr[i])   # smoothed face position
        tcy = cy - ch * HEADROOM_RATIO
        dz_x = cw * DEADZONE_X_RATIO / (1 + speed[i] / (cw * SPEED_REF_RATIO))
        dz_x = max(0.0, min(dz_x, (cw - head_w[i]) / 2))
        if abs(cx - ccx) > dz_x:
            ccx = cx - math.copysign(dz_x, cx - ccx)
        if abs(tcy - ccy) > dz_y:
            ccy = tcy - math.copysign(dz_y, tcy - ccy)
        xs.append(ccx - cw / 2)
        ys.append(ccy - ch / 2)

    # 2) Look-ahead smoothing. The clip is already recorded, so smooth with past AND
    # future frames: zero lag, the camera moves with him instead of chasing him.
    xs = gaussian_filter1d(np.clip(xs, 0, orig_w - cw), PATH_SIGMA, mode="nearest")
    ys = gaussian_filter1d(np.clip(ys, 0, orig_h - ch), PATH_SIGMA, mode="nearest")

    # 3) Hard rule: the head (face + room) is never outside the crop, on any frame.
    # Correct, soften the correction, then correct again so the guarantee is last.
    def keep_inside(xs, ys):
        out_x, out_y = xs.copy(), ys.copy()
        for i, p in enumerate(pts):
            left, right = p[0] - head_w[i] / 2, p[0] + head_w[i] / 2
            if right - left >= cw:
                out_x[i] = p[0] - cw / 2           # head wider than the crop: centre it
            else:
                out_x[i] = min(max(out_x[i], right - cw), left)
            top = p[1] - p[2] / 2 - room[i]
            bottom = p[1] + p[2] / 2 + room[i]
            if bottom - top < ch:
                out_y[i] = min(max(out_y[i], bottom - ch), top)
        return np.clip(out_x, 0, orig_w - cw), np.clip(out_y, 0, orig_h - ch)

    xs, ys = keep_inside(xs, ys)
    xs, ys = keep_inside(gaussian_filter1d(xs, 2, mode="nearest"),
                         gaussian_filter1d(ys, 2, mode="nearest"))
    path = [(even(x), even(y)) for x, y in zip(xs, ys)]
    return cw, ch, path


def still_crop(seg, geo, orig_w, orig_h):
    """
    A full-height 9:16 crop held still, centred on the faces in the segment (or the
    middle of the frame). The auto layout's stand-in for the whole-shot band inside a
    calm clip, so the clip never switches looks halfway through.
    """
    ch = orig_h
    cw = ch * 9 / 16
    if cw > orig_w:
        cw, ch = orig_w, orig_w * 16 / 9
    centres = [box[0] for f in range(seg["start"], seg["end"])
               if (box := _group_box(geo, f)) is not None]
    cx = float(np.median(centres)) if centres else orig_w / 2
    x = even(min(max(cx - cw / 2, 0), orig_w - cw))
    return even(cw), even(ch), [(x, 0)] * (seg["end"] - seg["start"])


# ════════════════════════════════════════════════════════════════════════════
#  STEP 7 : render segments -> concat
# ════════════════════════════════════════════════════════════════════════════

def render(render_src, render_fps, src_offset, segments, plans, work, out_path, frames=None):
    # Analysis ran at 25fps, but we render the FINAL pixels from the original
    # full-fps source so smoothness (e.g. 60fps gaming) is preserved. The crop
    # plan is time-based (seconds), so it maps onto any fps cleanly. src_offset
    # accounts for any start-trim done during analysis.
    # Pieces start and stop on exact frames of the render rate, so their lengths
    # add up exactly. Cutting at analysis times (multiples of 1/25s) let each piece
    # round by up to a frame on 24/30/60fps sources; over 14 pieces that drifted
    # the picture 268ms away from the sound.
    pieces = []
    for i, (seg, plan) in enumerate(zip(segments, plans)):
        t0 = src_offset + seg["start"] / FPS
        f0 = round(t0 * render_fps)
        n_out = round((src_offset + seg["end"] / FPS) * render_fps) - f0
        if n_out <= 0:
            continue                               # shorter than one output frame
        start = f0 / render_fps
        piece = work / f"seg_{i:04d}.mp4"
        if frames:
            shot = cv2.imread(frames[min(seg["start"], len(frames) - 1)])
            live(shot, f"Framing shot {i + 1} of {len(segments)}",
                 crop=None if plan is None else (plan[2][0][0], plan[2][0][1], plan[0], plan[1]))

        if plan is None:
            # FIT: the whole shot, sharp and full width, over a blurred copy of itself.
            vf = (f"setpts=PTS-STARTPTS,split=2[bg][fg];"
                  f"[bg]scale={TARGET_W}:{TARGET_H}:force_original_aspect_ratio=increase,"
                  f"crop={TARGET_W}:{TARGET_H},boxblur={FIT_BLUR}:{FIT_BLUR}[bgb];"
                  f"[fg]scale={TARGET_W}:-2:flags=lanczos[fgs];"
                  f"[bgb][fgs]overlay=(W-w)/2:(H-h)/2,setsar=1")
        else:
            cw, ch, path = plan
            # Per-frame crop position as an ffmpeg sendcmd script. We input-seek to
            # `start`, so the filter timeline starts at 0 there and analysis frame
            # i lands at (t0 - start) + i/FPS.
            sc = work / f"sc_{i:04d}.txt"
            lines, px, py = [], -1, -1
            for fi, (x, y) in enumerate(path):
                if x == px and y == py:
                    continue                       # skip duplicate (held) frames
                lines.append(f"{max(0.0, t0 - start + fi / FPS):.4f} crop x {x}, crop y {y};")
                px, py = x, y
            sc.write_text("\n".join(lines) + "\n")

            # Reference the sendcmd file by bare NAME and run ffmpeg with cwd=work,
            # so no Windows drive-letter colon ever enters the filter string (the
            # colon is ffmpeg's filter-option separator and breaks parsing).
            x0, y0 = path[0]
            vf = (f"setpts=PTS-STARTPTS,sendcmd=f={sc.name},"
                  f"crop={cw}:{ch}:{x0}:{y0},"
                  f"scale={TARGET_W}:{TARGET_H}:flags=lanczos,setsar=1")
        # Render video only here. Audio is attached once after every camera piece
        # is joined; independently AAC-encoding each piece adds encoder padding at
        # every hard cut and can create visible mouth delay.
        r = subprocess.run(
            f'ffmpeg -y -ss {start:.6f} -i "{render_src}" -vf "{vf}" -frames:v {n_out} '
            f'-c:v libx264 -preset fast -crf 18 -pix_fmt yuv420p '
            f'-an -r {render_fps} -movflags +faststart "{piece}"',
            shell=True, cwd=str(work), stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE, timeout=600)
        if piece.exists() and piece.stat().st_size > 1000:
            pieces.append(piece)
        else:
            print(f"[render] segment {i} failed: "
                  f"{r.stderr.decode(errors='ignore')[-300:]}", flush=True)

    if not pieces:
        raise RuntimeError("no segments rendered")

    joined_video = work / "joined_video.mp4"
    if len(pieces) == 1:
        shutil.copyfile(str(pieces[0]), str(joined_video))
    else:
        listfile = work / "concat.txt"
        listfile.write_text("".join(f"file '{p.as_posix()}'\n" for p in pieces))
        r = subprocess.run(
            f'ffmpeg -y -f concat -safe 0 -i "{listfile}" -c copy '
            f'-movflags +faststart "{joined_video}"',
            shell=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=600)
        if not joined_video.exists() or joined_video.stat().st_size < 1000:
            subprocess.run(
                f'ffmpeg -y -f concat -safe 0 -i "{listfile}" '
                f'-c:v libx264 -preset fast -crf 18 -pix_fmt yuv420p -an '
                f'-movflags +faststart "{joined_video}"',
                shell=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=600)

    mux_audio(joined_video, render_src, render_fps,
              src_offset + segments[0]["start"] / FPS, src_offset + segments[-1]["end"] / FPS, out_path)


def mux_audio(video, render_src, render_fps, t0, t1, out_path):
    """Attach the source audio for [t0, t1), cut on the same output frames the video used."""
    first = round(t0 * render_fps)
    last = round(t1 * render_fps)
    audio_start = first / render_fps
    duration = (last - first) / render_fps
    # No -shortest: -t already cuts the audio to the video's length, and with a
    # copied video stream -shortest cut 3 frames (120ms) off the end of the clip.
    r = subprocess.run(
        f'ffmpeg -y -i "{video}" -ss {audio_start:.3f} -t {duration:.3f} '
        f'-i "{render_src}" -map 0:v:0 -map "1:a:0?" -c:v copy '
        f'-af "asetpts=PTS-STARTPTS,aresample=async=1:first_pts=0" '
        f'-c:a aac -b:a 192k -movflags +faststart "{out_path}"',
        shell=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=600)
    if not Path(out_path).exists() or Path(out_path).stat().st_size < 1000:
        raise RuntimeError(f"continuous audio mux failed: {r.stderr.decode(errors='ignore')[-300:]}")


def verify_av_sync(video_path):
    """Reject timestamp drift before a clip can be delivered."""
    r = subprocess.run(
        f'ffprobe -v error -show_entries stream=codec_type,start_time,duration '
        f'-of json "{video_path}"',
        shell=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60)
    data = json.loads(r.stdout.decode(errors="ignore") or "{}")
    streams = data.get("streams", [])
    video = next((s for s in streams if s.get("codec_type") == "video"), None)
    audio = next((s for s in streams if s.get("codec_type") == "audio"), None)
    if not video or not audio:
        print("    sync check skipped: missing audio or video stream", flush=True)
        return
    v_start = float(video.get("start_time", 0) or 0)
    a_start = float(audio.get("start_time", 0) or 0)
    v_dur = float(video.get("duration", 0) or 0)
    a_dur = float(audio.get("duration", 0) or 0)
    start_delta = abs(v_start - a_start)
    duration_delta = abs(v_dur - a_dur)
    print(f"    A/V sync check: start delta={start_delta*1000:.1f}ms, "
          f"duration delta={duration_delta*1000:.1f}ms", flush=True)
    if start_delta > 0.080 or duration_delta > 0.120:
        raise RuntimeError(
            f"A/V sync verification failed: start={start_delta:.3f}s "
            f"duration={duration_delta:.3f}s")


# ════════════════════════════════════════════════════════════════════════════
#  Fallbacks + main
# ════════════════════════════════════════════════════════════════════════════

def center_crop(src, out):
    print("[fallback] static centre crop", flush=True)
    _run(f'ffmpeg -y -i "{src}" '
         f'-vf "crop=ih*9/16:ih:(iw-ih*9/16)/2:0,scale={TARGET_W}:{TARGET_H}:flags=lanczos" '
         f'-c:v libx264 -preset fast -crf 20 -pix_fmt yuv420p -c:a aac -b:a 192k '
         f'-movflags +faststart "{out}"')
    if not Path(out).exists() or Path(out).stat().st_size < 1000:
        shutil.copyfile(str(src), str(out))


def camera_motion(frames, shots):
    """
    How fast the source camera itself pans, in frame widths per second (75th
    percentile), from phase correlation between consecutive small frames; cuts
    are skipped. A tripod podcast is near 0; a walking IRL stream is not.
    """
    cuts = {a for a, _ in shots[1:]}
    size = (160, 90)
    window = cv2.createHanningWindow(size, cv2.CV_32F)
    speeds, prev = [], None
    for i, path in enumerate(frames):
        img = cv2.imread(path)
        if img is None:
            prev = None
            continue
        g = cv2.cvtColor(cv2.resize(img, size), cv2.COLOR_BGR2GRAY).astype(np.float32)
        if prev is not None and i not in cuts:
            (dx, dy), _ = cv2.phaseCorrelate(prev, g, window)
            speeds.append(float(np.hypot(dx / size[0], dy / size[1])) * FPS)
        prev = g
    return float(np.percentile(speeds, 75)) if speeds else 0.0


def calm_check(segments, shots, n_frames):
    """(reframes inside shots per 10s, share of frames shown whole) for a planned clip.
    Reframes at the source's own cuts don't count: the picture changes there anyway."""
    shot_starts = {a for a, _ in shots}
    moves = sum(1 for s in segments[1:] if s["start"] not in shot_starts)
    fit = sum(s["end"] - s["start"] for s in segments if s["layout"] == "fit")
    return moves / max(n_frames / FPS, 1.0) * 10, fit / max(n_frames, 1)


def autoframe(src_video, out_path, start=0.0, end=0.0, auto=False):
    """Reframe to 9:16. With auto=True, returns "wide" (and writes nothing) when the
    clip is too busy to follow, so the caller can show it whole over blur instead."""
    work = Path(out_path).parent / f"_af_{Path(out_path).stem}"
    if work.exists():
        shutil.rmtree(work, ignore_errors=True)
    work.mkdir(parents=True, exist_ok=True)
    try:
        print(">>> AUTOFRAME (Light-ASD active-speaker reframe)", flush=True)
        avi, wav, frames = preprocess(src_video, work, start, end)
        n_frames = len(frames)
        cap = cv2.VideoCapture(str(avi))
        orig_w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
        orig_h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
        cap.release()
        # native fps of the ORIGINAL source (we render the final video at this,
        # not the 25fps analysis rate, to keep 60fps smoothness)
        capf = cv2.VideoCapture(str(src_video))
        src_fps = capf.get(cv2.CAP_PROP_FPS) or 30.0
        capf.release()
        if not (1.0 < src_fps <= 121.0):
            src_fps = 30.0
        src_fps = min(src_fps, MAX_RENDER_FPS)   # cap render fps for speed
        print(f"    {orig_w}x{orig_h}, {n_frames} frames @ {FPS}fps analysis | "
              f"render @ {src_fps:.0f}fps", flush=True)

        # if already portrait-ish, no reframe needed
        if orig_w / orig_h <= 9 / 16 + 0.02:
            print("    source already vertical -> scale only", flush=True)
            center_crop(avi, out_path)
            return

        shots = detect_scenes(avi, frames)
        print(f"    {len(shots)} shot(s)", flush=True)

        # Auto, first look (cheap): a camera already moving under us can't be followed
        # calmly, so skip the face work entirely.
        if auto:
            motion = camera_motion(frames, shots)
            print(f"    camera motion {motion:.3f} widths/s (calm under {AUTO_MAX_CAMERA})", flush=True)
            if motion > AUTO_MAX_CAMERA:
                print("[AUTO] busy: the camera itself keeps moving -> full shot + blur", flush=True)
                return "wide"

        os.chdir(str(_VENDOR))      # S3FD weight path is cwd-relative
        det = S3FD(device=DEVICE)
        face_dets = detect_faces(det, frames)
        second_look(det, frames, face_dets, shots)
        os.chdir(_PREV_CWD)

        tracks = []
        for (a, b) in shots:
            if b - a >= MIN_TRACK:
                tracks.extend(track_faces(face_dets[a:b]))
        print(f"    {len(tracks)} face track(s)", flush=True)

        if tracks:
            crops_dir = work / "crops"
            crops_dir.mkdir(exist_ok=True)
            crop_bases = []
            for i, trk in enumerate(tracks):
                base = str(crops_dir / f"{i:05d}")
                crop_face_clip(trk, frames, wav, base)
                crop_bases.append(base)

            os.chdir(str(_VENDOR))
            asd = ASD(device=DEVICE)
            asd.loadParameters(_ASD_MODEL)
            asd.eval()
            os.chdir(_PREV_CWD)
            print("    scoring active speaker (Light-ASD)...", flush=True)
            raw_scores = score_tracks(asd, crop_bases)
            tracks_wrapped = [{"track": t} for t in tracks]

            segments, geo, debug_runs = build_speaker_timeline(
                tracks_wrapped, raw_scores, shots, n_frames, orig_h)
            segments = split_camera_jump_segments(segments, geo, orig_w)
        else:
            print("    no faces -> whole shot over blur", flush=True)
            segments, geo, debug_runs = [{"start": 0, "end": n_frames, "track": None}], {}, []

        plans = [plan_crop(s, geo, orig_w, orig_h) for s in segments]
        for s, p in zip(segments, plans):
            s["layout"] = "crop" if p is not None else "fit"

        # Auto, second look: would the crop keep jumping, or keep falling back to the
        # whole shot? Then show the whole clip that way, not half and half.
        if auto:
            moves, fit_share = calm_check(segments, shots, n_frames)
            print(f"    calm check: {moves:.1f} reframes/10s (max {AUTO_MAX_MOVES}), "
                  f"{fit_share:.0%} whole-shot (max {AUTO_MAX_FIT:.0%})", flush=True)
            if moves > AUTO_MAX_MOVES or fit_share > AUTO_MAX_FIT:
                print("[AUTO] busy: the crop would keep jumping -> full shot + blur", flush=True)
                return "wide"
            print("[AUTO] calm: following the speaker", flush=True)
            # The few whole-shot moments (a wide shot, nobody to frame) stay full screen too.
            plans = [p if p is not None else still_crop(s, geo, orig_w, orig_h)
                     for s, p in zip(segments, plans)]
            for s in segments:
                s["layout"] = "crop"

        debug_path = Path(out_path).with_suffix(".autoframe.json")
        debug_path.write_text(json.dumps({
            "input": str(src_video),
            "analysis_fps": FPS,
            "track_count": len(tracks),
            "segments": segments,
            "decisions": debug_runs,
        }, indent=2), encoding="utf-8")
        print(f"    framing diagnostics: {debug_path}", flush=True)
        print(f"    planned {len(segments)} segment(s) "
              f"(follow-cam within shot, hard cut on shot + speaker change)",
              flush=True)
        for s in segments:
            print(f"      [{s['start']/FPS:5.1f}s-{s['end']/FPS:5.1f}s] "
                  f"speaker={s['track']} layout={s['layout']}", flush=True)

        render(src_video, src_fps, start, segments, plans, work, Path(out_path), frames)
        if not Path(out_path).exists() or Path(out_path).stat().st_size < 1000:
            raise RuntimeError("render produced no output")
        verify_av_sync(out_path)
        print(f"[OK] {out_path}", flush=True)

    except Exception as exc:
        print(f"[ERROR] autoframe failed: {exc}", flush=True)
        traceback.print_exc()
        try:
            src = (work / "video.avi")
            center_crop(str(src if src.exists() else src_video), str(out_path))
        except Exception:
            shutil.copyfile(str(src_video), str(out_path))
    finally:
        os.chdir(_PREV_CWD)
        shutil.rmtree(work, ignore_errors=True)


AUTO_WIDE_EXIT = 3   # --auto decided the clip is too busy: nothing written, caller shows it whole


def main():
    auto = "--auto" in sys.argv
    args = [a for a in sys.argv[1:] if a != "--auto"]
    if len(args) < 2:
        print("Usage: python autoframe.py <input> <output> [start] [end] [--auto]", flush=True)
        sys.exit(1)
    inp = Path(args[0]).resolve()
    out = Path(args[1]).resolve()
    s = float(args[2]) if len(args) > 2 else 0.0
    e = float(args[3]) if len(args) > 3 else 0.0
    if not inp.exists():
        print(f"[FATAL] input not found: {inp}", flush=True)
        sys.exit(1)
    out.parent.mkdir(parents=True, exist_ok=True)
    if autoframe(str(inp), str(out), s, e, auto=auto) == "wide":
        sys.exit(AUTO_WIDE_EXIT)
    if not out.exists() or out.stat().st_size < 1000:
        print("[FATAL] no output produced", flush=True)
        sys.exit(1)
    print(f"[DONE] {out} ({out.stat().st_size} bytes)", flush=True)
    sys.exit(0)


if __name__ == "__main__":
    main()

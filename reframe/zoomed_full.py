"""
Full shot + blur, zoomed in as far as THIS clip allows.

    python reframe/zoomed_full.py <input> <output> <out_w> <out_h>

The wide shot sits as a box in the 9:16 with blur above and below (pipeline.js draws the
captions in the bottom blur). Instead of always showing the whole 16:9 frame, where people
are small, it zooms in on where they are:

  - ONE zoom for the whole clip, never changing mid-video (a zoom that moved looked like
    a glitch). It starts at the tightest allowed and loosens until it stops cutting people
    off much more often than the plain shot does. Too spread out = no zoom (1.0x, the
    plain full shot).
  - The box drifts lazily to keep the group in: it holds still while they stay in the
    middle, follows when they walk off-centre, smoothed over ~1.5 s, and jumps only on
    the source's own hard cuts.

Tried on stills of a walking Kai Cenat IRL clip: 1.6x cut Kai off in 13 of 55 moments,
1.35x kept everyone in and made them ~35% bigger.
"""
import os
import subprocess
import sys
from pathlib import Path

import numpy as np
from scipy.ndimage import gaussian_filter1d

from live_view import show as live   # the app's editor desk: what it's looking at right now

_VENDOR = Path(__file__).resolve().parent.parent / "vendor_lightasd"
DEVICE = os.environ.get("AUTOFRAME_DEVICE", "cpu")

SAMPLE_FPS = 2          # faces are looked for twice a second, on a half-size copy
MAX_ZOOM = 1.6
MIN_ZOOM = 1.08         # less than this isn't worth it: show the plain full shot
SHOULDERS = 0.6         # a person's width = face width + this much of it on each side (aimed for)
HEAD_ROOM = 0.15        # a face counts as cut off past this much of its width (never allowed often)
DEADZONE = 0.15         # the box holds still while the group's centre stays within
                        # this share of the box width either side of its centre
DRIFT_SIGMA = 3         # samples (1.5 s) of smoothing on the drift
SPREAD_PCT = 85         # how spread out the group "usually" is (logged)
EXTRA_CUTOFFS = 0.10    # loosen while it cuts someone off in >10% more moments than no zoom
CUT_SCENE = 0.4         # ffmpeg scene score for a hard cut (the drift may jump there)


def probe(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                          "stream=width,height:format=duration", "-of", "default=nw=1:nk=1", path],
                         capture_output=True, text=True).stdout.split()
    return int(out[0]), int(out[1]), float(out[2])


def sample_frames(path, w, h):
    sw, sh = w // 2 // 2 * 2, h // 2 // 2 * 2
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-an", "-vf", f"fps={SAMPLE_FPS},scale={sw}:{sh}",
                          "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], capture_output=True).stdout
    return np.frombuffer(raw, np.uint8).reshape(-1, sh, sw, 3), w / sw


def hard_cuts(path):
    """Times of real cuts: one isolated spike in the scene score. A whip pan on a walking
    IRL camera is a run of high scores, and doesn't count."""
    out = subprocess.run(["ffmpeg", "-hide_banner", "-i", path, "-an", "-vf",
                          "scale=270:-2,select='gte(scene,0)',metadata=print:file=-", "-f", "null", "-"],
                         capture_output=True, text=True).stdout
    frames, t = [], None
    for line in out.splitlines():
        if "pts_time:" in line:
            t = float(line.split("pts_time:")[1].split()[0])
        elif "scene_score=" in line and t is not None:
            frames.append((t, float(line.split("=")[1])))
    cuts = []
    for i, (t, s) in enumerate(frames):
        around = [n for _, n in frames[max(0, i - 3):i] + frames[i + 1:i + 4]]
        if s >= CUT_SCENE and max(around, default=0) < 0.4 * s:
            cuts.append(t)
    return cuts


def find_groups(frames, scale, h):
    """Per sample: (left, right, faces_left, faces_right) of everyone who matters, shoulders
    included / faces only, or None when nobody's there."""
    sys.path.insert(0, str(_VENDOR))
    cwd = os.getcwd()
    os.chdir(str(_VENDOR))            # S3FD's weight path is cwd-relative
    from model.faceDetector.s3fd import S3FD
    det = S3FD(device=DEVICE)
    os.chdir(cwd)
    groups = []
    for i, img in enumerate(frames):
        found = det.detect_faces(img, conf_th=0.9, scales=[0.5])
        live(img[:, :, ::-1], f"Finding faces · {i * 100 // max(1, len(frames))}%", [b[:4] for b in found])
        faces = [b[:4] * scale for b in found]
        if faces:
            biggest = max(f[3] - f[1] for f in faces)
            # The people the clip is about: not much smaller than the biggest face, not specks.
            faces = [f for f in faces if (f[3] - f[1]) >= max(0.5 * biggest, 0.04 * h)]
        if not faces:
            groups.append(None)
            continue
        groups.append((min(f[0] - SHOULDERS * (f[2] - f[0]) for f in faces),
                       max(f[2] + SHOULDERS * (f[2] - f[0]) for f in faces),
                       min(f[0] - HEAD_ROOM * (f[2] - f[0]) for f in faces),
                       max(f[2] + HEAD_ROOM * (f[2] - f[0]) for f in faces)))
    return groups


def drift(groups, win, w, cut_samples):
    """Box centre per sample: lazy follow of the group's centre, restarted at hard cuts."""
    centres, last = [], w / 2
    for g in groups:
        last = (g[0] + g[1]) / 2 if g else last
        centres.append(last)
    path = np.zeros(len(centres))
    bounds = [0] + sorted(c for c in cut_samples if 0 < c < len(centres)) + [len(centres)]
    for a, b in zip(bounds, bounds[1:]):
        cam, seg = centres[a], []
        for x in centres[a:b]:
            if abs(x - cam) > DEADZONE * win:
                cam = x - np.sign(x - cam) * DEADZONE * win
            seg.append(cam)
        if len(seg) > 1:
            seg = gaussian_filter1d(np.array(seg, float), DRIFT_SIGMA, mode="nearest")
        path[a:b] = np.clip(seg, win / 2, w - win / 2)
    return path


def cutoffs(groups, win, path):
    """Moments where someone's face (not just a shoulder) is past the box's edge."""
    return sum(1 for g, p in zip(groups, path) if g and (g[2] < p - win / 2 or g[3] > p + win / 2))


def choose(groups, w, cut_samples):
    """(zoom, box width, drift path) for the clip."""
    seen = [g[1] - g[0] for g in groups if g]
    plain = (1.0, w, np.full(len(groups), w / 2))
    if len(seen) < 0.3 * len(groups):
        print("    too few faces to aim a zoom -> plain full shot", flush=True)
        return plain
    # Start as tight as allowed and loosen 5% at a time until it stops cutting people off:
    # the tightest zoom this clip can take.
    win = w / MAX_ZOOM
    base = cutoffs(groups, w, plain[2])
    while True:
        path = drift(groups, win, w, cut_samples)
        extra = cutoffs(groups, win, path) - base
        if extra <= EXTRA_CUTOFFS * len(seen) or win >= w:
            break
        win = min(w, win * 1.05)
    zoom = w / win
    print(f"    group spread {np.percentile(seen, SPREAD_PCT) / w:.0%} of the frame, "
          f"{max(0, extra)} extra moment(s) of {len(seen)} with a face at the edge", flush=True)
    return plain if zoom < MIN_ZOOM else (zoom, win, path)


def x_expr(times, xs):
    """ffmpeg expression for the box's left edge over time: straight lines between
    (time, x) keys, as a balanced tree of if()s so long clips don't nest deeply."""
    def build(i, j):          # keys i..j, j > i
        if j - i == 1:
            t0, t1, x0, x1 = times[i], times[j], xs[i], xs[j]
            if t1 - t0 < 1e-6 or abs(x1 - x0) < 0.5:
                return f"{x1:.1f}"
            return f"({x0:.1f}+({x1 - x0:.2f})*(t-{t0:.3f})/{t1 - t0:.3f})"
        m = (i + j) // 2
        return f"if(lt(t,{times[m]:.3f}),{build(i, m)},{build(m, j)})"
    if len(times) == 1:
        return f"{xs[0]:.1f}"
    return f"if(lt(t,{times[0]:.3f}),{xs[0]:.1f},if(gte(t,{times[-1]:.3f}),{xs[-1]:.1f},{build(0, len(times) - 1)}))"


def main():
    src, out, ow, oh = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
    w, h, duration = probe(src)
    print(">>> ZOOMED FULL SHOT (one zoom per clip, lazy drift)", flush=True)
    frames, scale = sample_frames(src, w, h)
    cuts = hard_cuts(src)
    cut_samples = [int(np.ceil(c * SAMPLE_FPS)) for c in cuts]   # first sample after each cut
    zoom, win, path = choose(find_groups(frames, scale, h), w, cut_samples)
    win = int(win) // 2 * 2

    # Keys: one per sample, plus a step at every hard cut (the box may jump only there).
    times = [i / SAMPLE_FPS for i in range(len(path))]
    xs = [float(p - win / 2) for p in path]
    for c, s in sorted(zip(cuts, cut_samples), reverse=True):
        if 0 < s < len(path):
            times[s:s] = [c - 0.001, c]
            xs[s:s] = [xs[s - 1], xs[s]]
    x = x_expr(times, [min(max(v, 0), w - win) for v in xs])
    print(f"    zoom {zoom:.2f}x, box {win}x{h}, drift {np.ptp(path) / w:.0%} of the width, "
          f"{len(cuts)} hard cut(s)", flush=True)
    mid = len(frames) // 2
    live(frames[mid][:, :, ::-1], f"Keeping this box · {zoom:.2f}x zoom",
         crop=(min(max(path[mid] - win / 2, 0), w - win) / scale, 0, win / scale, h / scale), force=True)

    qw, qh = ow // 4, oh // 4       # the blur runs at quarter size: same look, far less work
    vf = (f"split=2[bg][fg];"
          f"[bg]scale={qw}:{qh}:force_original_aspect_ratio=increase,crop={qw}:{qh},gblur=sigma=10,"
          f"scale={ow}:{oh},colorchannelmixer=rr=0.75:gg=0.75:bb=0.75[bgb];"
          f"[fg]crop=w={win}:h={h}:x='{x}':y=0,scale={ow}:-2:flags=lanczos[fgs];"
          f"[bgb][fgs]overlay=(W-w)/2:(H-h)/2,setsar=1")
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", src, "-filter_complex", vf, "-c:v", "libx264", "-preset", "fast",
                    "-crf", "18", "-pix_fmt", "yuv420p", "-c:a", "copy", "-movflags", "+faststart", out], check=True)
    print(f"[OK] {out}", flush=True)


if __name__ == "__main__":
    main()

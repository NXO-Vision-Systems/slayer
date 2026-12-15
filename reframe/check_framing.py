"""
check_framing.py  —  does the finished vertical clip ever cut a face off?

Independent of autoframe's own plan: it runs face detection on the OUTPUT
video and reports two counts for the subject (biggest face, and anyone nearly
as big):
  FACE CUT    the face box runs off the left/right edge. Must be 0.
  HEAD TIGHT  less than HEAD_MARGIN of the face width spare on a side. Right
              for profiles (the back of the head); stricter than needed for a
              frontal extreme close-up, where the face fills half the width.

Faces smaller than MIN_FACE_RATIO of the frame height are ignored: those are
crowd faces or people inside a whole-shot (FIT) layout, not the subject.

Usage:
    python check_framing.py <video> [--every N] [--wide]
--wide: the clip uses the full-shot + blur layout; only faces in the sharp band count.
Prints one line per tight moment and both totals. Exit code 1 if any face is cut.
"""

import sys, os
from pathlib import Path

import cv2
import numpy as np

_VENDOR = Path(__file__).resolve().parent.parent / "vendor_lightasd"
sys.path.insert(0, str(_VENDOR))
_prev = os.getcwd()
os.chdir(str(_VENDOR))                      # S3FD weight path is cwd-relative
from model.faceDetector.s3fd import S3FD    # noqa: E402

MIN_FACE_RATIO = 0.05   # same floor autoframe uses for "the subject"
SUBJECT_REL_SIZE = 0.70 # same as autoframe: faces this share of the biggest are subjects
HEAD_MARGIN    = 0.35   # the detector's box is the FACE; hair and the back of the head
                        # reach ~this share of its width beyond it (in profile, more).
                        # Measured on TED: a face box 84px from the edge still had the
                        # back of the head cut off.
DET_SCALE      = 0.25   # 1080x1920 -> 270x480; subject faces are big here


def find_band(video, samples=8):
    """
    WIDE layout: the rows of the sharp band. The blurred background holds a giant
    soft copy of the shot (faces included) that would otherwise be judged too.
    Sharp rows have far more edge energy than blurred ones.
    """
    cap = cv2.VideoCapture(str(video))
    n = int(cap.get(cv2.CAP_PROP_FRAME_COUNT)) or 1
    profile = None
    for i in range(samples):
        cap.set(cv2.CAP_PROP_POS_FRAMES, int((i + 0.5) * n / samples))
        ok, fr = cap.read()
        if not ok:
            continue
        rows = np.abs(cv2.Laplacian(cv2.cvtColor(fr, cv2.COLOR_BGR2GRAY), cv2.CV_32F)).mean(axis=1)
        profile = rows if profile is None else profile + rows
    cap.release()
    smooth = np.convolve(profile, np.ones(15) / 15, mode="same")
    # Blur is most of the frame, so the median row is a blurred one. Measuring against
    # the sharpest rows instead failed twice: one hard edge line, then burned-in captions
    # (sharper than video) set the bar so high only the caption rows passed.
    sharp = smooth > 3 * np.median(smooth)
    best, start = None, None
    for y, s in enumerate(list(sharp) + [False]):
        if s and start is None:
            start = y
        elif not s and start is not None:
            if best is None or y - start > best[1] - best[0]:
                best = (start, y)
            start = None
    return best


def check(video, every=2, wide=False):
    band = find_band(video) if wide else None
    if wide:
        print(f"  sharp band: rows {band[0]}-{band[1]}" if band else "  sharp band: NOT FOUND, judging every face")
    det = S3FD(device="cpu")
    os.chdir(_prev)
    cap = cv2.VideoCapture(str(video))
    fps = cap.get(cv2.CAP_PROP_FPS) or 25.0
    w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    checked, clipped, face_cut, runs = 0, 0, 0, []
    idx = 0
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        if idx % every == 0:
            checked += 1
            rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
            faces = [b for b in det.detect_faces(rgb, conf_th=0.9, scales=[DET_SCALE])
                     if b[3] - b[1] >= MIN_FACE_RATIO * h]
            if band:
                # only faces in the sharp band; the blurred backdrop is not the subject
                faces = [b for b in faces if band[0] <= (b[1] + b[3]) / 2 <= band[1]
                         and b[3] - b[1] <= band[1] - band[0]]
            if faces:
                # Judge the subject only: the biggest face and anyone nearly as big.
                # A background person the source camera already cut isn't our crop.
                biggest = max(b[3] - b[1] for b in faces)
                faces = [b for b in faces if b[3] - b[1] >= SUBJECT_REL_SIZE * biggest]
            if any(b[0] <= 2 or b[2] >= w - 2 for b in faces):
                face_cut += 1                       # the face itself runs off the edge
                print(f"  FACE CUT at {idx / fps:.2f}s")
            room = [(b[0] - HEAD_MARGIN * (b[2] - b[0]), b[2] + HEAD_MARGIN * (b[2] - b[0])) for b in faces]
            cut = [(l, r) for l, r in room if l < 0 or r > w]
            if cut:
                clipped += 1
                t = idx / fps
                side = "left" if cut[0][0] < 0 else "right"
                if runs and t - runs[-1][1] <= (every + 0.5) / fps:
                    runs[-1][1] = t
                else:
                    runs.append([t, t, side])
        idx += 1
    cap.release()
    for a, b, side in runs:
        print(f"  head tight at the {side} edge: {a:.2f}s-{b:.2f}s")
    print(f"FACE CUT BY THE EDGE: {face_cut} of {checked} frames")
    print(f"HEAD TIGHT (less than {HEAD_MARGIN:.0%} of face width spare): {clipped} of {checked} frames"
          f" (every {every} frame(s), {w}x{h})")
    return face_cut


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("Usage: python check_framing.py <video> [--every N] [--wide]")
        sys.exit(2)
    every = int(sys.argv[sys.argv.index("--every") + 1]) if "--every" in sys.argv else 2
    sys.exit(1 if check(Path(sys.argv[1]).resolve(), every, "--wide" in sys.argv) else 0)

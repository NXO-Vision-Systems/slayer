"""
blurred_fill.py  —  "Zoomed" blurred-fill vertical layout.

For 16:9 content that shouldn't be face-tracked (gameplay, screen-recordings,
sports, anything where the action sits in the centre). Instead of dropping the
whole 16:9 frame as a tiny strip in the middle, this ZOOMS INTO the centre
action so the sharp video is big, and uses a blurred copy of itself to fill the
rest. No tracking — just a fixed centre zoom.

  +-------------+
  |   blur      |   small top margin
  | +---------+ |
  | | SHARP   | |   zoomed-in centre of the 16:9 (~55% of the height),
  | | ACTION  | |   rounded corners + drop shadow
  | +---------+ |
  |   blur      |   bottom zone kept CLEAR for big captions
  +-------------+

Usage:
    python blurred_fill.py <input.mp4> <output.mp4>
"""

import sys
import os
import subprocess
from pathlib import Path
from PIL import Image, ImageDraw

# ── Layout ──────────────────────────────────────────────────────────────────
TARGET_H = int(os.environ.get("OUTPUT_HEIGHT", "1920"))
TARGET_W = int(round(TARGET_H * 9 / 16)) // 2 * 2

FG_WIDTH  = TARGET_W
FG_HEIGHT = int(round(TARGET_H * 0.55)) // 2 * 2
TOP_MARGIN = int(round(TARGET_H * 0.146))
CORNER_RADIUS = max(16, int(round(TARGET_H / 60)))

BG_BLUR_STRENGTH = 40  # heavy background blur

SHADOW_OPACITY = 0.5
SHADOW_BLUR    = 25
SHADOW_OFFSET_Y = 12


def render_blurred_fill(input_path: Path, output_path: Path):
    print(">>> BLURRED FILL (zoomed centre) RENDERER RUNNING", flush=True)
    print(f"Input:  {input_path}", flush=True)
    print(f"Output: {output_path}", flush=True)

    # 1. Rounded-corner mask for the sharp foreground (PIL = fast + crisp)
    mask_path = output_path.parent / f"_mask_{output_path.stem}.png"
    img = Image.new("L", (FG_WIDTH, FG_HEIGHT), 0)
    ImageDraw.Draw(img).rounded_rectangle(
        [(0, 0), (FG_WIDTH, FG_HEIGHT)], radius=CORNER_RADIUS, fill=255)
    img.save(mask_path)

    # 2. Single-pass FFmpeg filter
    vf = (
        f"[0:v]split=2[bg][fg];"

        # Background: fill the whole 9:16 and blur it heavily
        f"[bg]scale={TARGET_W}:{TARGET_H}:force_original_aspect_ratio=increase,"
        f"crop={TARGET_W}:{TARGET_H},"
        f"boxblur={BG_BLUR_STRENGTH}:{BG_BLUR_STRENGTH}[bgb];"

        # Foreground: ZOOM INTO the centre — scale to COVER the sharp box then
        # crop, so the action is big (drops the unimportant left/right edges).
        f"[fg]scale={FG_WIDTH}:{FG_HEIGHT}:force_original_aspect_ratio=increase,"
        f"crop={FG_WIDTH}:{FG_HEIGHT},format=yuva420p[fgs];"

        # Mask (used twice: rounding + drop shadow)
        f"[1:v]format=yuva420p[mask_fg];"
        f"[1:v]format=yuva420p[mask_sh];"
        f"[fgs][mask_fg]alphamerge[fg_rounded];"

        # Drop shadow from the mask
        f"[mask_sh]colorchannelmixer=rr=0:gg=0:bb=0:aa={SHADOW_OPACITY},"
        f"boxblur={SHADOW_BLUR}:{SHADOW_BLUR}[shadow];"

        # Composite: shadow then sharp card, anchored at TOP_MARGIN (upper area)
        f"[bgb][shadow]overlay=(W-w)/2:{TOP_MARGIN + SHADOW_OFFSET_Y}[bgs];"
        f"[bgs][fg_rounded]overlay=(W-w)/2:{TOP_MARGIN}"
    )

    cmd = [
        "ffmpeg", "-y",
        "-i", str(input_path),
        "-loop", "1", "-i", str(mask_path),
        "-filter_complex", vf,
        "-c:v", "libx264", "-crf", "18", "-preset", "fast",
        "-pix_fmt", "yuv420p", "-profile:v", "high", "-level", "4.1",
        "-c:a", "aac", "-b:a", "256k",
        "-shortest", "-movflags", "+faststart",
        str(output_path),
    ]
    result = subprocess.run(cmd, capture_output=True, text=True)

    if mask_path.exists():
        mask_path.unlink()

    if result.returncode != 0:
        print(f"[ERROR] FFmpeg failed (rc={result.returncode})", flush=True)
        print("\n".join((result.stderr or "").splitlines()[-20:]), flush=True)
        sys.exit(1)

    print(f"Render complete -> {output_path}", flush=True)


if __name__ == "__main__":
    if len(sys.argv) < 3:
        print("Usage: python blurred_fill.py <input.mp4> <output.mp4>")
        sys.exit(1)
    render_blurred_fill(Path(sys.argv[1]), Path(sys.argv[2]))

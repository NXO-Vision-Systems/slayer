"""
Draws AppIcon.icns from the Slayer mark in web/src/Logo.tsx (32x32 viewBox),
on a dark macOS-style rounded square. Needs Pillow + numpy; build.sh only runs
this when AppIcon.icns is missing.

    ~/.venvs/slayer/bin/python macapp/make_icon.py
"""
import subprocess, sys, tempfile
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

HERE = Path(__file__).resolve().parent
SS = 4                      # supersample, then scale down for clean edges
N = 1024 * SS


def px(v):                  # 32-unit logo coords -> canvas pixels
    scale = 600 * SS / 32
    return (512 * SS - 16 * scale) + v * scale


def u(v):                   # logo stroke widths -> canvas pixels
    return v * 600 * SS / 32


def master():
    img = Image.new("RGBA", (N, N), (0, 0, 0, 0))

    # Background tile: Apple's icon grid puts an 824px rounded square inside 1024.
    y = np.linspace(0, 1, N, dtype="float32")[:, None, None]
    top, bottom = np.array([28, 28, 36], "float32"), np.array([6, 6, 9], "float32")
    grad = np.broadcast_to(top + (bottom - top) * y, (N, N, 3))
    tile = Image.fromarray(np.dstack([grad, np.full((N, N), 255)]).astype("uint8"), "RGBA")
    mask = Image.new("L", (N, N), 0)
    ImageDraw.Draw(mask).rounded_rectangle([100 * SS, 100 * SS, 924 * SS, 924 * SS], radius=185 * SS, fill=255)
    img.paste(tile, (0, 0), mask)
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([100 * SS, 100 * SS, 924 * SS, 924 * SS], radius=185 * SS,
                        outline=(255, 255, 255, 22), width=3 * SS)

    # 9:16 frame + play button
    d.rounded_rectangle([px(8), px(2.5), px(24), px(29.5)], radius=u(4), outline="white", width=round(u(2.4)))
    d.polygon([(px(13.5), px(11.5)), (px(13.5), px(20.5)), (px(20.5), px(16))], fill="white")

    # The slash: a wide dark cut, then the blue -> magenta stroke on top.
    a, b = (px(3), px(27.5)), (px(29), px(4.5))
    for width, fill in ((u(5), (6, 6, 9, 255)), (u(2.2), None)):
        line = Image.new("L", (N, N), 0)
        ld = ImageDraw.Draw(line)
        ld.line([a, b], fill=255, width=round(width))
        for cx, cy in (a, b):  # round caps
            ld.ellipse([cx - width / 2, cy - width / 2, cx + width / 2, cy + width / 2], fill=255)
        if fill:
            img.paste(Image.new("RGBA", (N, N), fill), (0, 0), line)
        else:
            img.paste(gradient(a, b), (0, 0), line)

    return img.resize((1024, 1024), Image.LANCZOS)


def gradient(a, b):
    """#2962ff -> #d500f9 along a->b, held at blue until 30% like the SVG stop."""
    ys, xs = np.mgrid[0:N, 0:N].astype("float32")
    vx, vy = b[0] - a[0], b[1] - a[1]
    t = ((xs - a[0]) * vx + (ys - a[1]) * vy) / (vx * vx + vy * vy)
    t = np.clip((t - 0.3) / 0.7, 0, 1)[..., None]
    c0, c1 = np.array([0x29, 0x62, 0xFF], "float32"), np.array([0xD5, 0x00, 0xF9], "float32")
    rgb = c0 + (c1 - c0) * t
    return Image.fromarray(np.dstack([rgb, np.full((N, N), 255)]).astype("uint8"), "RGBA")


def main():
    icon = master()
    icon.save(HERE / "AppIcon.png")
    with tempfile.TemporaryDirectory() as tmp:
        iconset = Path(tmp) / "AppIcon.iconset"
        iconset.mkdir()
        for size in (16, 32, 128, 256, 512):
            icon.resize((size, size), Image.LANCZOS).save(iconset / f"icon_{size}x{size}.png")
            icon.resize((size * 2, size * 2), Image.LANCZOS).save(iconset / f"icon_{size}x{size}@2x.png")
        subprocess.run(["iconutil", "-c", "icns", str(iconset), "-o", str(HERE / "AppIcon.icns")], check=True)
    print(HERE / "AppIcon.icns")


if __name__ == "__main__":
    sys.exit(main())

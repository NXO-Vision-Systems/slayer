"""
The TikTok title box: black text on white rounded boxes, one box per line, stacked
into one shape like TikTok's own "background" text style.

    python nxo_clip/title_card.py <out.png> <width> "<title>"

Font: TikTok Sans (TikTok's own, SIL OFL, from Google Fonts). Emoji: Noto emoji images
(free to use), drawn from nxo_clip/title_fonts/emoji; an emoji without an image there is
left out. The PNG is transparent around the box; pipeline.js lays it over the clip.
"""
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

FONTS = Path(__file__).resolve().parent / "title_fonts"
SIZE = 76                 # text size at 1080 wide (matched to a real TikTok title)
MAX_LINE = 0.86           # longest line, share of the width
PAD_X, PAD_Y = 30, 10     # box padding around each line
LINE_H = 1.22             # line height, in text sizes
RADIUS = 24


def font(size):
    f = ImageFont.truetype(str(FONTS / "TikTokSans.ttf"), size)
    f.set_variation_by_name("SemiBold")
    return f


def emoji_image(ch):
    path = FONTS / "emoji" / f"emoji_u{ord(ch):x}.png"
    return Image.open(path).convert("RGBA") if path.exists() else None


def runs(word):
    """A word as (text | emoji image) pieces; variation selectors dropped."""
    out, buf = [], ""
    for ch in word:
        if ord(ch) in (0xFE0F, 0x200D):
            continue
        img = emoji_image(ch) if ord(ch) > 0x2000 else None
        if img is not None:
            if buf:
                out.append(buf)
                buf = ""
            out.append(img)
        elif ord(ch) <= 0xFFFF or emoji_image(ch) is None and ch.isprintable() and ord(ch) < 0x1F000:
            buf += ch
    if buf:
        out.append(buf)
    return out


def main():
    out, width, title = sys.argv[1], int(sys.argv[2]), sys.argv[3]
    scale = width / 1080
    f = font(round(SIZE * scale))
    esize = round(SIZE * 1.05 * scale)
    space = f.getlength(" ")

    def piece_w(p):
        return f.getlength(p) if isinstance(p, str) else esize

    # Wrap words into lines no wider than MAX_LINE. An emoji rides with the word before it:
    # alone on the last line it looked like a stray sticker.
    words = []
    for w in (runs(t) for t in title.split()):
        if not w:
            continue
        if words and all(not isinstance(p, str) for p in w):
            words[-1] = words[-1] + [" "] + w
        else:
            words.append(w)
    lines, cur, cur_w = [], [], 0.0
    for w in words:
        ww = sum(piece_w(p) for p in w)
        if cur and cur_w + space + ww > width * MAX_LINE:
            lines.append((cur, cur_w))
            cur, cur_w = [], 0.0
        cur_w = cur_w + (space if cur else 0) + ww
        cur.append(w)
    if cur:
        lines.append((cur, cur_w))

    lh = round(SIZE * LINE_H * scale)
    px, py, r = round(PAD_X * scale), round(PAD_Y * scale), round(RADIUS * scale)
    height = len(lines) * lh + 2 * py
    img = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    # Boxes first (they overlap into one shape), then the text on top.
    for i, (_, lw) in enumerate(lines):
        x0 = (width - lw) / 2 - px
        d.rounded_rectangle([x0, i * lh, x0 + lw + 2 * px, (i + 1) * lh + 2 * py], radius=r, fill=(255, 255, 255, 255))
    ascent, descent = f.getmetrics()
    for i, (line, lw) in enumerate(lines):
        x = (width - lw) / 2
        base = i * lh + py + (lh - (ascent + descent)) / 2
        for k, w in enumerate(line):
            if k:
                x += space
            for p in w:
                if isinstance(p, str):
                    d.text((x, base), p, font=f, fill=(0, 0, 0, 255))
                    x += f.getlength(p)
                else:
                    e = p.resize((esize, esize), Image.LANCZOS)
                    img.alpha_composite(e, (round(x), round(base + (ascent + descent - esize) / 2)))
                    x += esize
    img.save(out)


if __name__ == "__main__":
    main()

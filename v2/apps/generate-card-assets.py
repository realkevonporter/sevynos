#!/usr/bin/env python3
"""Pre-render Solitaire's realistic card art to PNG assets.

Why: the SevynOS-side react-native-svg implementation turns every
Path fill into ~1 Fabric View per pixel row, so one SVG card face
cost 250-400 Views and the opening board 5,000+ — every animation
frame re-rendered all of it on the JS thread (lag/freeze, Kevon
2026-12-22). The same art rendered once to PNGs costs one host
Image per card.

Output: assets/solitaire/cards/{AS..KC,back}.png at 3x the card
size (288x336 for the 96x112 card). make-bundles.py stages them
under assets/cards/ in the .sevyn bundle; the app loads them from
/var/lib/sevyn/apps/solitaire/assets/cards/.

Run: python3 generate-card-assets.py   (from v2/apps; needs Pillow)
The art mirrors the SVG originals that shipped in 1.2.0 build6:
ivory gradient + linen texture, traditional pips, illustrated
mirrored J/Q/K courts, Ace medallion, patterned blue back.
"""
import re
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

S = 3  # supersample / asset scale
W, H = 96, 112

SUIT_PATHS = {
    "S": "M50 4 C64 28 90 44 90 64 C90 81 76 90 62 84 C64 92 68 97 75 100 L25 100 C32 97 36 92 38 84 C24 90 10 81 10 64 C10 44 36 28 50 4 Z",
    "H": "M50 94 C20 67 5 49 5 30 C5 14 18 5 32 5 C42 5 48 11 50 18 C52 11 58 5 68 5 C82 5 95 14 95 30 C95 49 80 67 50 94 Z",
    "D": "M50 2 L88 50 L50 98 L12 50 Z",
    "C": "M50 4 C62 4 70 14 70 25 C70 32 66 38 60 41 C72 38 84 46 84 59 C84 72 73 80 61 77 C63 86 68 94 75 100 L25 100 C32 94 37 86 39 77 C27 80 16 72 16 59 C16 46 28 38 40 41 C34 38 30 32 30 25 C30 14 38 4 50 4 Z",
}
SUITS = ["S", "H", "D", "C"]


def rank_label(rank):
    return {1: "A", 11: "J", 12: "Q", 13: "K"}.get(rank, str(rank))


def card_color(suit):
    return "#dc2626" if suit in "HD" else "#111827"


def pip_layout(rank):
    L, C, R = 0.28, 0.5, 0.72
    rows = {
        2: [(C, 0.14), (C, 0.86)],
        3: [(C, 0.14), (C, 0.5), (C, 0.86)],
        4: [(L, 0.14), (R, 0.14), (L, 0.86), (R, 0.86)],
        5: [(L, 0.14), (R, 0.14), (C, 0.5), (L, 0.86), (R, 0.86)],
        6: [(L, 0.14), (R, 0.14), (L, 0.5), (R, 0.5), (L, 0.86), (R, 0.86)],
        7: [(L, 0.14), (R, 0.14), (C, 0.32), (L, 0.5), (R, 0.5), (L, 0.86), (R, 0.86)],
        8: [(L, 0.14), (R, 0.14), (C, 0.32), (L, 0.5), (R, 0.5), (C, 0.68), (L, 0.86), (R, 0.86)],
        9: [(L, 0.12), (R, 0.12), (L, 0.38), (R, 0.38), (C, 0.5), (L, 0.62), (R, 0.62), (L, 0.88), (R, 0.88)],
        10: [(L, 0.12), (R, 0.12), (C, 0.25), (L, 0.38), (R, 0.38), (L, 0.62), (R, 0.62), (C, 0.75), (L, 0.88), (R, 0.88)],
    }
    return [(x, y, y > 0.55) for x, y in rows.get(rank, [])]


def flatten_path(d, fn):
    """Parse an M/L/C/Z path, flatten beziers, map points via fn.
    Returns a list of polygons (one per subpath)."""
    tokens = re.findall(r"[MLCZ]|-?\d+(?:\.\d+)?", d)
    polys, poly, cur, i, cmd = [], [], (0, 0), 0, None
    while i < len(tokens):
        if tokens[i] in "MLCZ":
            cmd = tokens[i]
            i += 1
            if cmd == "Z":
                if poly:
                    polys.append(poly)
                    poly = []
                continue
        nums = []
        need = 6 if cmd == "C" else 2
        while len(nums) < need:
            nums.append(float(tokens[i]))
            i += 1
        if cmd == "M":
            if poly:
                polys.append(poly)
            cur = (nums[0], nums[1])
            poly = [fn(*cur)]
            cmd = "L"
        elif cmd == "L":
            cur = (nums[0], nums[1])
            poly.append(fn(*cur))
        elif cmd == "C":
            p0, p1, p2, p3 = cur, (nums[0], nums[1]), (nums[2], nums[3]), (nums[4], nums[5])
            for step in range(1, 25):
                t = step / 24
                mt = 1 - t
                x = mt**3 * p0[0] + 3 * mt**2 * t * p1[0] + 3 * mt * t**2 * p2[0] + t**3 * p3[0]
                y = mt**3 * p0[1] + 3 * mt**2 * t * p1[1] + 3 * mt * t**2 * p2[1] + t**3 * p3[1]
                poly.append(fn(x, y))
            cur = p3
    if poly:
        polys.append(poly)
    return polys


def draw_path(draw, d, fn, fill, opacity=1.0, outline=None, width=1):
    for poly in flatten_path(d, fn):
        if len(poly) >= 3:
            draw.polygon(poly, fill=fill)
        if outline:
            draw.line(poly + [poly[0]], fill=outline, width=width)


def pip(draw, suit, cx, cy, size, color, flipped=False):
    k = size / 100 * S
    draw_path(
        draw,
        SUIT_PATHS[suit],
        lambda x, y: (
            (cx + ((50 - x) if flipped else (x - 50)) * size / 100) * S,
            (cy + ((50 - y) if flipped else (y - 50)) * size / 100) * S,
        ),
        color,
    )


def gradient(size, stops):
    """Diagonal linear gradient through (offset, hex) stops."""
    w, h = size
    img = Image.new("RGB", size)
    px = img.load()
    cols = [(o, tuple(int(c[i:i + 2], 16) for i in (1, 3, 5))) for o, c in stops]
    for y in range(h):
        for x in range(w):
            t = (x / w + y / h) / 2
            for (o1, c1), (o2, c2) in zip(cols, cols[1:]):
                if o1 <= t <= o2:
                    f = 0 if o2 == o1 else (t - o1) / (o2 - o1)
                    px[x, y] = tuple(round(c1[i] + (c2[i] - c1[i]) * f) for i in range(3))
                    break
            else:
                px[x, y] = cols[-1][1]
    return img


def rounded_mask(radius=8):
    mask = Image.new("L", (W * S, H * S), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        [0, 0, W * S - 1, H * S - 1], radius=radius * S, fill=255
    )
    return mask


def court(draw, suit, rank, mirrored):
    red = suit in "HD"
    robe = "#b91c1c" if red else "#1e3a8a"
    robe2 = "#7f1d1d" if red else "#172554"
    gold, skin = "#d4a017", "#f2c79b"
    hair = "#5b3413" if rank == 12 else "#e5e7eb" if rank == 13 else "#2f2118"

    def fn(x, y):
        return ((96 - x) if mirrored else x) * S, ((112 - y) if mirrored else y) * S

    def cy(y):
        return (112 - y) if mirrored else y

    draw_path(draw, "M48 44 C34 48 26 62 24 84 L72 84 C70 62 62 48 48 44 Z", fn, robe)
    draw_path(draw, "M48 44 C42 58 40 70 40 84 L56 84 C56 70 54 58 48 44 Z", fn, robe2)
    draw_path(draw, "M30 82 L66 52 L70 58 L36 86 Z", fn, gold)
    draw_path(draw, "M38 46 L48 56 L58 46 L54 42 L48 48 L42 42 Z", fn, "#fff7e0")
    draw.ellipse([(48 - 11) * S, (cy(34) - 11) * S, (48 + 11) * S, (cy(34) + 11) * S],
                 fill=skin, outline="#c98d5e", width=S)
    draw_path(draw, "M37 34 C36 22 42 16 48 16 C54 16 60 22 59 34 C56 27 52 24 48 24 C44 24 40 27 37 34 Z", fn, hair)
    if rank == 13:
        draw_path(draw, "M36 20 L38 8 L44 15 L48 6 L52 15 L58 8 L60 20 Z", fn, gold,
                  outline="#92680a", width=S)
        draw_path(draw, "M40 38 C42 48 45 52 48 52 C51 52 54 48 56 38 C52 43 44 43 40 38 Z", fn, hair)
    elif rank == 12:
        draw_path(draw, "M38 18 L42 9 L48 15 L54 9 L58 18 C52 21 44 21 38 18 Z", fn, gold,
                  outline="#92680a", width=S)
        draw_path(draw, "M37 30 C34 42 34 52 37 60 L42 60 C40 48 40 38 41 30 Z "
                        "M59 30 C62 42 62 52 59 60 L54 60 C56 48 56 38 55 30 Z", fn, hair)
        draw.ellipse([(48 - 3.4) * S, (cy(58) - 3.4) * S, (48 + 3.4) * S, (cy(58) + 3.4) * S],
                     fill="#38bdf8", outline=gold, width=S)
    else:
        draw_path(draw, "M36 22 C40 12 56 12 60 22 C52 18 44 18 36 22 Z", fn, robe2)
        draw_path(draw, "M57 16 C64 6 70 4 74 5 C70 12 64 16 58 18 Z", fn, "#16a34a")
    sx = (96 - 68) if mirrored else 68
    ex = (96 - 64) if mirrored else 64
    draw.line([sx * S, cy(30) * S, ex * S, cy(78) * S], fill=gold, width=round(2.4 * S))
    draw.ellipse([(sx - 4) * S, (cy(27) - 4) * S, (sx + 4) * S, (cy(27) + 4) * S],
                 fill=gold, outline="#92680a", width=S)
    pip(draw, suit, 48, cy(72), 17, "#fff7e0", flipped=mirrored)


def font(size):
    for path in (
        "/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    ):
        if Path(path).exists():
            return ImageFont.truetype(path, size * S)
    return ImageFont.load_default()


def corner_index(img, suit, rank, bottom):
    """Rank + small pip in the corner; bottom corner rotated 180."""
    color = card_color(suit)
    tile = Image.new("RGBA", (22 * S, 30 * S), (0, 0, 0, 0))
    d = ImageDraw.Draw(tile)
    label = rank_label(rank)
    f = font(13 if rank == 10 else 15)
    tw = d.textlength(label, font=f)
    d.text(((22 * S - tw) / 2, 0), label, font=f, fill=color)
    pip(d, suit, 11, 23, 12, color)
    if bottom:
        tile = tile.rotate(180)
        img.paste(tile, ((W - 24) * S, (H - 32) * S), tile)
    else:
        img.paste(tile, (2 * S, 2 * S), tile)


def face(suit, rank):
    img = gradient((W * S, H * S),
                   [(0, "#fffdf4"), (0.55, "#f7f1de"), (1, "#ece2c8")]).convert("RGBA")
    draw = ImageDraw.Draw(img, "RGBA")
    for i in range(7):
        for j in range(9):
            cx, cy = (10 + i * 13) * S, (9 + j * 12) * S
            draw.ellipse([cx - S, cy - S, cx + S, cy + S], fill=(0, 0, 0, 13))
    draw.rounded_rectangle([3 * S, 3 * S, (W - 3) * S, (H - 3) * S],
                           radius=6 * S, outline="#d8cfae", width=S)
    color = card_color(suit)
    if rank == 1:
        pip(draw, suit, 48, 56, 62, color)
        draw.ellipse([(48 - 40) * S, (56 - 40) * S, (48 + 40) * S, (56 + 40) * S],
                     outline=color, width=S)
        draw.ellipse([(48 - 35) * S, (56 - 35) * S, (48 + 35) * S, (56 + 35) * S],
                     outline="#d4a017", width=S)
    elif rank >= 11:
        draw.rounded_rectangle([17 * S, 7 * S, 79 * S, 105 * S], radius=5 * S,
                               fill="#fdf0e3" if suit in "HD" else "#e8edf7",
                               outline="#d4a017", width=round(1.4 * S))
        court(draw, suit, rank, False)
        court(draw, suit, rank, True)
        draw.line([17 * S, 56 * S, 79 * S, 56 * S], fill="#d4a017", width=S)
    else:
        for x, y, flipped in pip_layout(rank):
            pip(draw, suit, 17 + x * 62, 9 + y * 94, 19, color, flipped=flipped)
    sheen = Image.new("RGBA", img.size, (0, 0, 0, 0))
    ImageDraw.Draw(sheen).polygon(
        [(x * S, y * S) for x, y in
         [(0, 26), (58, 0), (96, 0), (96, 14), (30, 62), (0, 78)]],
        fill=(255, 255, 255, 28))
    img.alpha_composite(sheen)
    draw = ImageDraw.Draw(img, "RGBA")
    corner_index(img, suit, rank, False)
    corner_index(img, suit, rank, True)
    img.putalpha(rounded_mask())
    return img


def back():
    img = gradient((W * S, H * S),
                   [(0, "#2563eb"), (0.5, "#1e40af"), (1, "#172554")]).convert("RGBA")
    draw = ImageDraw.Draw(img, "RGBA")
    for i in range(-6, 14):
        draw.line([i * 12 * S, 0, (i * 12 + 56) * S, H * S],
                  fill=(147, 197, 253, 89), width=S)
        draw.line([(i * 12 + 56) * S, 0, i * 12 * S, H * S],
                  fill=(147, 197, 253, 89), width=S)
    draw.rounded_rectangle([5 * S, 5 * S, (W - 5) * S, (H - 5) * S],
                           radius=6 * S, outline="#f8fafc", width=2 * S)
    draw.rounded_rectangle([10 * S, 10 * S, (W - 10) * S, (H - 10) * S],
                           radius=5 * S, outline="#d4a017", width=round(1.2 * S))
    draw.ellipse([(48 - 25) * S, (56 - 25) * S, (48 + 25) * S, (56 + 25) * S],
                 fill="#172554", outline="#d4a017", width=2 * S)
    draw.ellipse([(48 - 20) * S, (56 - 20) * S, (48 + 20) * S, (56 + 20) * S],
                 outline="#93c5fd", width=S)
    pip(draw, "S", 48, 56, 30, "#f8fafc")
    sheen = Image.new("RGBA", img.size, (0, 0, 0, 0))
    ImageDraw.Draw(sheen).polygon(
        [(x * S, y * S) for x, y in
         [(0, 26), (58, 0), (96, 0), (96, 14), (30, 62), (0, 78)]],
        fill=(255, 255, 255, 24))
    img.alpha_composite(sheen)
    img.putalpha(rounded_mask())
    return img


def main():
    out = Path(__file__).parent / "assets" / "solitaire" / "cards"
    out.mkdir(parents=True, exist_ok=True)
    for suit in SUITS:
        for rank in range(1, 14):
            face(suit, rank).save(out / f"{rank_label(rank)}{suit}.png", optimize=True)
    back().save(out / "back.png", optimize=True)
    print(f"wrote 53 card PNGs to {out}")


if __name__ == "__main__":
    main()

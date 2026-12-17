#!/usr/bin/env python3
"""Build the SevynOS app-icon set (direction C — App-icon style).

Draws every glyph as a white-on-transparent mask at 4x supersample with
PIL, downscales with LANCZOS, and saves PNGs. No external assets.

Direction C (Kevon, 2026-11-10): full-bleed rounded-square icon with a
vertical gradient built from the app's tile colour + white filled glyph
(iOS/macOS-like). The icon replaces the dock tile background; the
monogram letter stays rendered underneath as a fallback for apps with
no staged icon (the host painter silently skips a missing file).

Surfaces (all shipped at exactly their display size — the host painter
is nearest-neighbour, so a 2x asset would alias):
  icons/<id>.png            80x80, radius 12  — dock tile (matches Dock.tsx)
  icons/large/<id>.png      72x72, radius 18  — EmptyState tile (App.tsx)
  icons/hero/<id>.png       96x96, radius 20  — fallback screen tile (App.tsx)
  icons/small/<id>.png      40x40, radius 8   — Store list row (App.tsx)
  icons/title/<id>.png      20x20, glyph only — window title bar
  icons/symbols/*.png       exact surface size — close, plus, up,
                            chevrons, wifi, battery, volume

Regenerate: python3 v2/shell/icons/build_icons.py   (from the repo root)
"""
import math
import os

from PIL import Image, ImageDraw, ImageFilter

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = HERE  # icons land next to this script: v2/shell/icons/

SS = 4  # supersample factor; all glyph coords are in 64-space
SIZE = 64

# App id -> tile colour. The 13 stock apps match v2/shell/src/apps.ts;
# calls is the M10 working title (M10 plan §3: calls #7c3aed — voice
# + video in one app, Kevon 2026-12-04) — its icon is staged now so
# the dock shows it the moment M10 lands. Installer (M11)
# and Tokrah (M6, third-party) have no apps.ts entry but are dock
# apps, so they get icons too — a missing icon would silently fall
# back to the flat monogram tile.
APPS = {
    "files": "#3b82f6",
    "terminal": "#111827",
    "browser": "#0ea5e9",
    "settings": "#6b7280",
    "music": "#ec4899",
    "photos": "#f59e0b",
    "calendar": "#ef4444",
    "notes": "#eab308",
    "calculator": "#8b5cf6",
    "camera": "#14b8a6",
    "video": "#6366f1",
    "messages": "#22c55e",
    "store": "#f97316",
    "solitaire": "#16a34a",
    # Maps is a standalone Store app like solitaire (not in
    # apps.ts), but its icon is staged now so the dock shows it
    # the moment the app installs. Green-700: darker than
    # solitaire #16a34a / messages #22c55e.
    "maps": "#15803d",
    "calls": "#7c3aed",
    "installer": "#2563eb",
    "tokrah": "#E52B42",
}


def hexrgb(h):
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def lighten(rgb, f):
    return tuple(min(255, int(c + (255 - c) * f)) for c in rgb)


def darken(rgb, f):
    return tuple(max(0, int(c * (1 - f))) for c in rgb)


def new_mask():
    return Image.new("L", (SIZE * SS, SIZE * SS), 0)


def mask_to_rgba(mask, size, color=(255, 255, 255, 255)):
    m = mask.resize((size, size), Image.LANCZOS)
    rgba = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    solid = Image.new("RGBA", (size, size), color)
    rgba.paste(solid, (0, 0), m)
    return rgba


def finish(mask, size=SIZE):
    return mask_to_rgba(mask, size)


# ---------------------------------------------------------------- glyphs
# Each takes an ImageDraw on a 4x mask (coords in 64-space * SS).
# Filled style: solid white shapes; "erased" parts (fill=0) let the
# tile gradient show through (display strips, key dots, lens holes).

def g_terminal(d, w):
    # ">" chevron + "_" underscore
    s = SS
    d.line([(20 * s, 20 * s), (32 * s, 32 * s), (20 * s, 44 * s)],
           fill=255, width=w, joint="curve")
    d.line([(37 * s, 44 * s), (52 * s, 44 * s)], fill=255, width=w)


def g_files(d, w):
    # folder: tab + body (filled: solid silhouette)
    s = SS
    d.rounded_rectangle([(10 * s, 24 * s), (54 * s, 50 * s)],
                        radius=4 * s, fill=255)
    d.rectangle([(10 * s, 18 * s), (28 * s, 27 * s)], fill=255)


def g_browser(d, w):
    # globe: solid disc, meridian + equator erased
    s = SS
    d.ellipse([(12 * s, 12 * s), (52 * s, 52 * s)], fill=255)
    d.ellipse([(23 * s, 12 * s), (41 * s, 52 * s)], outline=0, width=3 * s)
    d.line([(12 * s, 32 * s), (52 * s, 32 * s)], fill=0, width=3 * s)


def g_settings(d, w):
    # gear: 8 teeth + disc, centre hole erased
    s = SS
    cx, cy = 32 * s, 32 * s
    for k in range(8):
        a = math.radians(k * 45)
        a1, a2 = a - 0.20, a + 0.20
        pts = [
            (cx + 13 * s * math.cos(a1), cy + 13 * s * math.sin(a1)),
            (cx + 13 * s * math.cos(a2), cy + 13 * s * math.sin(a2)),
            (cx + 21 * s * math.cos(a2), cy + 21 * s * math.sin(a2)),
            (cx + 21 * s * math.cos(a1), cy + 21 * s * math.sin(a1)),
        ]
        d.polygon(pts, fill=255)
    d.ellipse([(17 * s, 17 * s), (47 * s, 47 * s)], fill=255)
    d.ellipse([(25 * s, 25 * s), (39 * s, 39 * s)], fill=0)


def g_calculator(d, w):
    # calculator body, display strip + 3x2 keys erased
    s = SS
    d.rounded_rectangle([(12 * s, 10 * s), (52 * s, 54 * s)],
                        radius=5 * s, fill=255)
    d.rectangle([(18 * s, 16 * s), (46 * s, 24 * s)], fill=0)
    for x in (18, 29, 40):
        for y in (30, 40):
            d.rectangle([(x * s, y * s), ((x + 7) * s, (y + 7) * s)], fill=0)


def g_camera(d, w):
    # camera body + top bump, lens hole erased, lens dot kept
    s = SS
    d.rectangle([(24 * s, 13 * s), (40 * s, 21 * s)], fill=255)
    d.rounded_rectangle([(10 * s, 20 * s), (54 * s, 50 * s)],
                        radius=6 * s, fill=255)
    d.ellipse([(25 * s, 26 * s), (39 * s, 40 * s)], fill=0)
    d.ellipse([(30 * s, 31 * s), (34 * s, 35 * s)], fill=255)


def g_video(d, w):
    # play triangle in a rounded screen: screen outline erased
    # inside, triangle kept — reads as a player at dock size
    s = SS
    d.rounded_rectangle([(8 * s, 14 * s), (56 * s, 50 * s)],
                        radius=6 * s, fill=255)
    d.rounded_rectangle([(14 * s, 20 * s), (50 * s, 44 * s)],
                        radius=3 * s, fill=0)
    d.polygon([(28 * s, 25 * s), (28 * s, 39 * s), (41 * s, 32 * s)],
              fill=255)


def g_messages(d, w):
    # speech bubble + tail, three typing dots erased
    s = SS
    d.rounded_rectangle([(10 * s, 14 * s), (54 * s, 44 * s)],
                        radius=9 * s, fill=255)
    d.polygon([(18 * s, 42 * s), (32 * s, 42 * s), (18 * s, 54 * s)],
              fill=255)
    for x in (18, 29, 40):
        d.ellipse([(x * s, 26 * s), ((x + 6) * s, 32 * s)], fill=0)


def g_video_calls(d, w):
    # video camera: body + lens wedge
    s = SS
    d.rounded_rectangle([(8 * s, 18 * s), (38 * s, 46 * s)],
                        radius=5 * s, fill=255)
    d.polygon([(38 * s, 24 * s), (52 * s, 15 * s), (52 * s, 49 * s),
               (38 * s, 40 * s)], fill=255)


def g_music(d, w):
    # eighth note: head + stem + flag
    s = SS
    d.ellipse([(13 * s, 40 * s), (26 * s, 53 * s)], fill=255)
    d.rectangle([(23 * s, 14 * s), (27 * s, 44 * s)], fill=255)
    d.polygon([(27 * s, 14 * s), (45 * s, 20 * s), (45 * s, 31 * s),
               (27 * s, 26 * s)], fill=255)


def g_photos(d, w):
    # landscape: sun + mountains
    s = SS
    d.ellipse([(38 * s, 18 * s), (50 * s, 30 * s)], fill=255)
    d.polygon([(10 * s, 52 * s), (26 * s, 30 * s), (35 * s, 43 * s),
               (43 * s, 33 * s), (54 * s, 52 * s)], fill=255)


def g_store(d, w):
    # shopping bag: body + handle arc
    s = SS
    d.rounded_rectangle([(14 * s, 22 * s), (50 * s, 54 * s)],
                        radius=4 * s, fill=255)
    d.arc([(22 * s, 10 * s), (42 * s, 30 * s)], 180, 360,
          fill=255, width=5 * s)


def g_calendar(d, w):
    # calendar page: rings + header band + date squares erased
    s = SS
    d.rectangle([(20 * s, 8 * s), (24 * s, 16 * s)], fill=255)
    d.rectangle([(40 * s, 8 * s), (44 * s, 16 * s)], fill=255)
    d.rounded_rectangle([(12 * s, 14 * s), (52 * s, 52 * s)],
                        radius=5 * s, fill=255)
    d.rectangle([(12 * s, 24 * s), (52 * s, 27 * s)], fill=0)
    for x, y in ((19, 33), (29, 33), (39, 33), (19, 43)):
        d.rectangle([(x * s, y * s), ((x + 6) * s, (y + 6) * s)], fill=0)


def g_notes(d, w):
    # notepad page, three ruled lines erased
    s = SS
    d.rounded_rectangle([(14 * s, 10 * s), (50 * s, 54 * s)],
                        radius=4 * s, fill=255)
    d.rectangle([(20 * s, 20 * s), (44 * s, 23 * s)], fill=0)
    d.rectangle([(20 * s, 28 * s), (44 * s, 31 * s)], fill=0)
    d.rectangle([(20 * s, 36 * s), (38 * s, 39 * s)], fill=0)


def g_installer(d, w):
    # download arrow: shaft + head + install tray
    s = SS
    d.rectangle([(29 * s, 8 * s), (35 * s, 36 * s)], fill=255)
    d.polygon([(18 * s, 32 * s), (46 * s, 32 * s), (32 * s, 50 * s)],
              fill=255)
    d.rectangle([(12 * s, 54 * s), (52 * s, 58 * s)], fill=255)


def g_solitaire(d, w):
    # spade: two lobes + inverted triangle + stem
    s = SS
    d.ellipse([(12 * s, 24 * s), (32 * s, 42 * s)], fill=255)
    d.ellipse([(32 * s, 24 * s), (52 * s, 42 * s)], fill=255)
    d.polygon([(14 * s, 38 * s), (50 * s, 38 * s), (32 * s, 10 * s)],
              fill=255)
    d.rectangle([(29 * s, 40 * s), (35 * s, 54 * s)], fill=255)


def g_maps(d, w):
    # Map pin: disc + pointer triangle + erased centre hole (the
    # hole lets the tile gradient show through).
    s = SS
    d.ellipse([(14 * s, 10 * s), (50 * s, 46 * s)], fill=255)
    d.polygon([(20 * s, 36 * s), (44 * s, 36 * s), (32 * s, 58 * s)], fill=255)
    d.ellipse([(24 * s, 20 * s), (40 * s, 36 * s)], fill=0)


def g_tokrah(d, w):
    # bold "T" monogram
    s = SS
    d.rectangle([(12 * s, 14 * s), (52 * s, 24 * s)], fill=255)
    d.rectangle([(27 * s, 24 * s), (37 * s, 54 * s)], fill=255)


GLYPHS = {
    "terminal": g_terminal,
    "files": g_files,
    "browser": g_browser,
    "settings": g_settings,
    "calculator": g_calculator,
    "camera": g_camera,
    "video": g_video,
    "messages": g_messages,
    "calls": g_video_calls,
    "music": g_music,
    "photos": g_photos,
    "store": g_store,
    "solitaire": g_solitaire,
    "maps": g_maps,
    "calendar": g_calendar,
    "notes": g_notes,
    "installer": g_installer,
    "tokrah": g_tokrah,
}


def draw_glyph(app):
    """White filled glyph on transparent bg, 64x64."""
    mask = new_mask()
    d = ImageDraw.Draw(mask)
    # Terminal + files are stroked shapes in the sample script; at
    # filled weight they draw with a thick stroke.
    if app == "terminal":
        g_terminal(d, int(8 * SS))
    elif app == "files":
        g_files(d, int(8 * SS))
    else:
        GLYPHS[app](d, 0)
    return finish(mask)


def appicon(app, size, radius):
    """Full-bleed rounded-square icon: gradient + white glyph."""
    base = hexrgb(APPS[app])
    top = lighten(base, 0.22)
    bot = darken(base, 0.14)
    grad = Image.new("RGB", (1, size))
    px = grad.load()
    for y in range(size):
        t = y / (size - 1)
        px[0, y] = tuple(int(top[i] + (bot[i] - top[i]) * t) for i in range(3))
    grad = grad.resize((size, size))
    amask = Image.new("L", (size * SS, size * SS), 0)
    ImageDraw.Draw(amask).rounded_rectangle(
        [(0, 0), (size * SS - 1, size * SS - 1)], radius=radius * SS, fill=255)
    amask = amask.resize((size, size), Image.LANCZOS)
    icon = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    icon.paste(grad, (0, 0), amask)
    # Glyph fills 56/64 of the tile at 80px; scale proportionally.
    gs = round(size * 56 / 80)
    glyph = draw_glyph(app).resize((gs, gs), Image.LANCZOS)
    off = (size - gs) // 2
    icon.alpha_composite(glyph, (off, off))
    return icon


# ---------------------------------------------------------------- symbols
# White glyphs on transparent bg, drawn at exact display size.
# Each takes an ImageDraw on a 4x mask in the symbol's own pixel space.

def s_close(d, w):
    s = SS
    d.line([(3 * s, 3 * s), (13 * s, 13 * s)], fill=255, width=3 * s)
    d.line([(13 * s, 3 * s), (3 * s, 13 * s)], fill=255, width=3 * s)


def s_plus(d, w):
    s = SS
    d.line([(8 * s, 3 * s), (8 * s, 13 * s)], fill=255, width=3 * s)
    d.line([(3 * s, 8 * s), (13 * s, 8 * s)], fill=255, width=3 * s)


def s_up(d, w):
    s = SS
    d.line([(8 * s, 5 * s), (8 * s, 13 * s)], fill=255, width=3 * s)
    d.line([(8 * s, 3 * s), (4 * s, 8 * s)], fill=255, width=3 * s)
    d.line([(8 * s, 3 * s), (12 * s, 8 * s)], fill=255, width=3 * s)


def s_chevron_left(d, w):
    s = SS
    d.line([(11 * s, 4 * s), (5 * s, 12 * s)], fill=255, width=int(3.5 * s))
    d.line([(5 * s, 12 * s), (11 * s, 20 * s)], fill=255, width=int(3.5 * s))


def s_chevron_right(d, w):
    s = SS
    d.line([(5 * s, 4 * s), (11 * s, 12 * s)], fill=255, width=int(3.5 * s))
    d.line([(11 * s, 12 * s), (5 * s, 20 * s)], fill=255, width=int(3.5 * s))


def s_wifi(d, w):
    # Three arcs + dot, centred on (10, 13).
    s = SS
    for r in (5, 9, 13):
        d.arc([(10 - r) * s, (13 - r) * s, (10 + r) * s, (13 + r) * s],
              225, 315, fill=255, width=2 * s)
    d.ellipse([(8 * s, 11 * s), (12 * s, 14 * s)], fill=255)


def s_battery(d, w):
    # Outline only — the charge fill is a View sized by the tray.
    # Inner clear area: x 2..22, y 2..11 (fill: left 2, top 2, h 9).
    s = SS
    d.rounded_rectangle([(0, 0), (24 * s, 13 * s)], radius=3 * s,
                        outline=255, width=2 * s)
    d.rectangle([(25 * s, 5 * s), (27 * s, 9 * s)], fill=255)


def s_volume(d, w):
    # Speaker cone + two sound arcs.
    s = SS
    d.polygon([(1 * s, 6 * s), (7 * s, 6 * s), (13 * s, 2 * s),
               (13 * s, 14 * s), (7 * s, 10 * s), (1 * s, 10 * s)],
              fill=255)
    d.arc([(11 * s, 3 * s), (19 * s, 13 * s)], 315, 45,
          fill=255, width=2 * s)
    d.arc([(7 * s, -1 * s), (23 * s, 17 * s)], 315, 45,
          fill=255, width=2 * s)


def s_control_center(d, w):
    # Two horizontal sliders (Control Center): track lines + round
    # knobs at different positions. The knobs are solid circles that
    # cover the track where they sit — the iOS sliders look.
    s = SS
    d.line([(2 * s, 6 * s), (18 * s, 6 * s)], fill=255, width=2 * s)
    d.line([(2 * s, 14 * s), (18 * s, 14 * s)], fill=255, width=2 * s)
    d.ellipse([(2.5 * s, 2.5 * s), (9.5 * s, 9.5 * s)], fill=255)
    d.ellipse([(10.5 * s, 10.5 * s), (17.5 * s, 17.5 * s)], fill=255)


def s_god(d, w):
    # Crown (god-mode mark): three spikes, the middle tallest, on a
    # base band. Filled silhouette — reads at tray size. Drawn white;
    # it sits inside the amber GOD pill (fixed colour in both modes),
    # so no dark variant is needed (the dark variants exist for
    # symbols that sit directly on the light bar).
    s = SS
    d.polygon(
        [
            (2 * s, 13 * s),
            (2 * s, 8 * s),
            (3.5 * s, 5 * s),
            (5.5 * s, 9 * s),
            (8 * s, 3 * s),
            (10.5 * s, 9 * s),
            (12.5 * s, 5 * s),
            (14 * s, 8 * s),
            (14 * s, 13 * s),
        ],
        fill=255,
    )


# Transport glyphs (Music app): drawn in the same 16x16 space as
# close/plus, so the transport buttons read at the same weight.
def s_play(d, w):
    # Right-pointing triangle.
    s = SS
    d.polygon([(5 * s, 3 * s), (5 * s, 13 * s), (12 * s, 8 * s)], fill=255)


def s_pause(d, w):
    # Two bars.
    s = SS
    d.rectangle([(4 * s, 3 * s), (7 * s, 13 * s)], fill=255)
    d.rectangle([(9 * s, 3 * s), (12 * s, 13 * s)], fill=255)


def s_previous(d, w):
    # Bar + left-pointing triangle (skip-to-previous).
    s = SS
    d.rectangle([(3 * s, 3 * s), (5 * s, 13 * s)], fill=255)
    d.polygon([(13 * s, 3 * s), (13 * s, 13 * s), (6 * s, 8 * s)], fill=255)


def s_next(d, w):
    # Right-pointing triangle + bar (skip-to-next).
    s = SS
    d.polygon([(3 * s, 3 * s), (3 * s, 13 * s), (10 * s, 8 * s)], fill=255)
    d.rectangle([(11 * s, 3 * s), (13 * s, 13 * s)], fill=255)


# Sidebar + search + AirPlay glyphs (Music app, mockup build):
# drawn in 20x20 space, displayed at 20 (sidebar / Now Playing
# bar) or 16 (search field — the painter scales with bilinear
# sampling, so one master serves both).
def s_clock(d, w):
    # Circle outline + hands (12 and 3).
    s = SS
    d.ellipse([(2 * s, 2 * s), (18 * s, 18 * s)], outline=255, width=2 * s)
    d.line([(10 * s, 10 * s), (10 * s, 5 * s)], fill=255, width=2 * s)
    d.line([(10 * s, 10 * s), (14 * s, 10 * s)], fill=255, width=2 * s)


def s_mic(d, w):
    # Capsule + cradle arc + stem + base.
    s = SS
    d.rounded_rectangle([(7 * s, 2 * s), (13 * s, 11 * s)], radius=3 * s, fill=255)
    d.arc([(4 * s, 7 * s), (16 * s, 17 * s)], 0, 180, fill=255, width=2 * s)
    d.line([(10 * s, 12 * s), (10 * s, 17 * s)], fill=255, width=2 * s)
    d.line([(7 * s, 17 * s), (13 * s, 17 * s)], fill=255, width=2 * s)


def s_disc(d, w):
    # Vinyl: outer ring + inner ring + centre dot.
    s = SS
    d.ellipse([(2 * s, 2 * s), (18 * s, 18 * s)], outline=255, width=2 * s)
    d.ellipse([(7 * s, 7 * s), (13 * s, 13 * s)], outline=255, width=2 * s)
    d.ellipse([(9 * s, 9 * s), (11 * s, 11 * s)], fill=255)


def s_note(d, w):
    # Eighth note: head + stem + flag.
    s = SS
    d.ellipse([(4 * s, 13 * s), (9 * s, 18 * s)], fill=255)
    d.line([(8 * s, 4 * s), (8 * s, 14 * s)], fill=255, width=2 * s)
    d.polygon([(8 * s, 4 * s), (13 * s, 7 * s), (8 * s, 9 * s)], fill=255)


def s_heart(d, w):
    # Two lobes + point.
    s = SS
    d.ellipse([(3 * s, 4 * s), (10 * s, 11 * s)], fill=255)
    d.ellipse([(10 * s, 4 * s), (17 * s, 11 * s)], fill=255)
    d.polygon([(4 * s, 8 * s), (16 * s, 8 * s), (10 * s, 18 * s)], fill=255)


def s_bolt(d, w):
    # Lightning bolt.
    s = SS
    d.polygon(
        [
            (11 * s, 2 * s),
            (5 * s, 11 * s),
            (9 * s, 11 * s),
            (8 * s, 18 * s),
            (15 * s, 9 * s),
            (11 * s, 9 * s),
        ],
        fill=255,
    )


def s_search(d, w):
    # Magnifier: ring + handle.
    s = SS
    d.ellipse([(3 * s, 3 * s), (14 * s, 14 * s)], outline=255, width=2 * s)
    d.line([(12 * s, 12 * s), (17 * s, 17 * s)], fill=255, width=3 * s)


def s_bell(d, w):
    # Bell (notifications): dome + flared skirt + clapper dot.
    # The dome is the top half of an ellipse; the skirt flares
    # wider than the dome's base; the clapper hangs below it.
    s = SS
    d.ellipse([(9 * s, 1 * s), (11 * s, 3 * s)], fill=255)
    d.pieslice([(4 * s, 3 * s), (16 * s, 15 * s)], 180, 360, fill=255)
    d.rectangle([(3 * s, 9 * s), (17 * s, 13 * s)], fill=255)
    d.ellipse([(9 * s, 14 * s), (11 * s, 16 * s)], fill=255)


def s_moon(d, w):
    # Crescent moon (Focus mode): a filled disc with an offset disc
    # erased from it — the mask is monochrome, so fill=0 cuts the
    # crescent out of the disc.
    s = SS
    d.ellipse([(4 * s, 2 * s), (16 * s, 18 * s)], fill=255)
    d.ellipse([(8 * s, 0 * s), (20 * s, 14 * s)], fill=0)


def s_airplay(d, w):
    # Triangle over a screen (AirPlay glyph).
    s = SS
    d.polygon([(10 * s, 2 * s), (4 * s, 11 * s), (16 * s, 11 * s)], fill=255)
    d.rounded_rectangle([(3 * s, 13 * s), (17 * s, 18 * s)], radius=2 * s,
                        outline=255, width=2 * s)


# Control Center glyphs (Slice 2, mockup cc tiles + footer + sliders):
# drawn in 20x20 space like the tray symbols. White on the accent /
# muted tile disc; dark variants for the footer buttons on light
# surfaces (DARK_APP_SYMBOLS below).
def s_bluetooth(d, w):
    # The Bluetooth rune: vertical stem with two triangles.
    s = SS
    d.line([(7 * s, 3 * s), (13 * s, 7 * s), (7 * s, 10 * s),
            (13 * s, 13 * s), (7 * s, 17 * s)], fill=255, width=2 * s,
           joint="curve")
    d.line([(7 * s, 3 * s), (7 * s, 17 * s)], fill=255, width=2 * s)


def s_airplane(d, w):
    # Plane silhouette, nose up (the mockup's i-plane shape).
    s = SS
    d.polygon(
        [(10 * s, 2 * s), (12 * s, 4 * s), (12 * s, 8 * s),
         (18 * s, 12 * s), (18 * s, 14 * s), (12 * s, 12.5 * s),
         (12 * s, 16 * s), (14 * s, 18 * s), (14 * s, 19 * s),
         (10 * s, 18 * s), (6 * s, 19 * s), (6 * s, 18 * s),
         (8 * s, 16 * s), (8 * s, 12.5 * s), (2 * s, 14 * s),
         (2 * s, 12 * s), (8 * s, 8 * s), (8 * s, 4 * s)],
        fill=255,
    )


def s_sun(d, w):
    # Disc + eight rays (brightness / Light segment).
    import math
    s = SS
    d.ellipse([(7 * s, 7 * s), (13 * s, 13 * s)], fill=255)
    for k in range(8):
        a = k * math.pi / 4
        x0, y0 = 10 + 4.6 * math.cos(a), 10 + 4.6 * math.sin(a)
        x1, y1 = 10 + 6.8 * math.cos(a), 10 + 6.8 * math.sin(a)
        d.line([(x0 * s, y0 * s), (x1 * s, y1 * s)], fill=255, width=2 * s)


def s_lock(d, w):
    # Shackle arc + body + keyhole dot.
    s = SS
    d.arc([(6 * s, 2 * s), (14 * s, 12 * s)], 180, 360, fill=255, width=2 * s)
    d.line([(6 * s, 7 * s), (6 * s, 10 * s)], fill=255, width=2 * s)
    d.line([(14 * s, 7 * s), (14 * s, 10 * s)], fill=255, width=2 * s)
    d.rounded_rectangle([(4 * s, 9 * s), (16 * s, 18 * s)], radius=2 * s,
                        fill=255)
    d.ellipse([(9 * s, 12 * s), (11 * s, 14 * s)], fill=0)


def s_gear(d, w):
    # Ring + hub + eight teeth (Settings).
    import math
    s = SS
    for k in range(8):
        a = k * math.pi / 4
        x0, y0 = 10 + 5.2 * math.cos(a), 10 + 5.2 * math.sin(a)
        x1, y1 = 10 + 7.6 * math.cos(a), 10 + 7.6 * math.sin(a)
        d.line([(x0 * s, y0 * s), (x1 * s, y1 * s)], fill=255,
               width=int(2.6 * s))
    d.ellipse([(4.5 * s, 4.5 * s), (15.5 * s, 15.5 * s)], fill=255)
    d.ellipse([(7.5 * s, 7.5 * s), (12.5 * s, 12.5 * s)], fill=0)


def s_power(d, w):
    # Arc open at the top + stem.
    s = SS
    d.arc([(4 * s, 4 * s), (16 * s, 16 * s)], 300, 240, fill=255, width=2 * s)
    d.line([(10 * s, 2 * s), (10 * s, 9 * s)], fill=255, width=2 * s)


SYMBOLS = {
    # name -> (width, height, draw fn)
    "close": (16, 16, s_close),
    "plus": (16, 16, s_plus),
    "up": (16, 16, s_up),
    "chevron-left": (16, 24, s_chevron_left),
    "chevron-right": (16, 24, s_chevron_right),
    "wifi": (20, 14, s_wifi),
    "battery": (28, 14, s_battery),
    "volume": (20, 16, s_volume),
    "control-center": (20, 20, s_control_center),
    "god": (16, 16, s_god),
    "play": (16, 16, s_play),
    "pause": (16, 16, s_pause),
    "previous": (16, 16, s_previous),
    "next": (16, 16, s_next),
    "clock": (20, 20, s_clock),
    "mic": (20, 20, s_mic),
    "disc": (20, 20, s_disc),
    "note": (20, 20, s_note),
    "heart": (20, 20, s_heart),
    "bolt": (20, 20, s_bolt),
    "search": (20, 20, s_search),
    "airplay": (20, 20, s_airplay),
    "bell": (20, 20, s_bell),
    "moon": (20, 20, s_moon),
    "bluetooth": (20, 20, s_bluetooth),
    "airplane": (20, 20, s_airplane),
    "sun": (20, 20, s_sun),
    "lock": (20, 20, s_lock),
    "gear": (20, 20, s_gear),
    "power": (20, 20, s_power),
}

# Tray symbols that also appear on the light top bar (surface (i)):
# the white glyphs would be invisible on light glass, so a dark
# variant (tokens.text.primary, #14141A) is generated into
# symbols-dark/ and picked by traySymbolPath() in icons.ts.
DARK_TRAY_SYMBOLS = ("wifi", "battery", "volume", "control-center", "bell", "moon")
DARK_GLYPH = (20, 20, 26, 255)  # #14141A

# Transport glyphs for the Music app's light surfaces (same dark
# variant as the tray symbols — the white glyphs would be invisible
# on the light toolbar / Now Playing bar).
DARK_APP_SYMBOLS = (
    "play",
    "pause",
    "previous",
    "next",
    "clock",
    "mic",
    "disc",
    "note",
    "heart",
    "bolt",
    "search",
    "airplay",
    "bluetooth",
    "airplane",
    "sun",
    "lock",
    "gear",
    "power",
)


def draw_symbol(name, dark=False):
    w, h, fn = SYMBOLS[name]
    mask = Image.new("L", (w * SS, h * SS), 0)
    fn(ImageDraw.Draw(mask), 0)
    color = DARK_GLYPH if dark else (255, 255, 255, 255)
    if w == h:
        return mask_to_rgba(mask, w, color)
    return _resize_rgba(mask, w, h, color)


def _resize_rgba(mask, w, h, color=(255, 255, 255, 255)):
    m = mask.resize((w, h), Image.LANCZOS)
    rgba = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    solid = Image.new("RGBA", (w, h), color)
    rgba.paste(solid, (0, 0), m)
    return rgba


def main():
    for sub in ("large", "hero", "small", "title", "symbols",
                "symbols-dark"):
        os.makedirs(os.path.join(OUT, sub), exist_ok=True)
    for app in APPS:
        appicon(app, 80, 12).save(os.path.join(OUT, app + ".png"))
        appicon(app, 72, 18).save(os.path.join(OUT, "large", app + ".png"))
        appicon(app, 96, 20).save(os.path.join(OUT, "hero", app + ".png"))
        appicon(app, 40, 8).save(os.path.join(OUT, "small", app + ".png"))
        draw_glyph(app).resize((20, 20), Image.LANCZOS).save(
            os.path.join(OUT, "title", app + ".png"))
    for name in SYMBOLS:
        draw_symbol(name).save(os.path.join(OUT, "symbols", name + ".png"))
    for name in DARK_TRAY_SYMBOLS + DARK_APP_SYMBOLS:
        draw_symbol(name, dark=True).save(
            os.path.join(OUT, "symbols-dark", name + ".png"))

    # Preview sheet: all dock icons in a row on the dock bg.
    n = len(APPS)
    sheet = Image.new("RGBA", (n * 80 + (n - 1) * 8 + 16, 96), (16, 16, 20, 255))
    for i, app in enumerate(APPS):
        tile = Image.open(os.path.join(OUT, app + ".png"))
        sheet.alpha_composite(tile, (8 + i * 88, 8))
    sheet.convert("RGB").save(os.path.join(OUT, "preview-dock.png"))
    print("wrote", len(APPS), "dock icons + variants +",
          len(SYMBOLS), "symbols to", OUT)
    build_file_icons()


# ---------------------------------------------------------------- file/folder icons
# Yaru style (Kevon, 2026-11-30 — "Just make ours like Ubuntu's"):
# a wide squat folder, back piece + tab DARKER than the front, the
# tab swooping down in an S-curve on the top-left, the front body
# inset so the back shows as a thin sliver at the top and sides;
# white documents with a folded corner, accent glyphs, and exactly
# the same height as the folders (Kevon's correction, 2026-11-30).
# Geometry measured from the real Yaru asset (ubuntu/yaru master,
# icons/Yaru/256x256/places/folder.png): opaque bbox 242x206,
# aspect W/H 1.169, front #DA5B2A, back/tab #A22805.
#
# One 256px-tall master per icon: the PNG is 256 tall including a
# 16px shadow zone at the bottom, so the visible icon is 240 tall
# and folders/files share the same height. The soft shadow is baked
# into the PNG alpha (the host painter has no blur/shadow op).
# The host painter draws images with bilinear sampling, so one
# master scales cleanly to every display size (no per-size assets).
#
# Colour: the folder takes the user's accent (six accents from
# v2/rn/renderer/tokens.js), NOT Ubuntu orange — violet default.
# The back is the front darkened in HLS (lightness x 0.73, same
# hue/saturation): that reproduces the confirmed mockup's violet
# back #2E2EB0 from the #5B5BD6 front (asserted below — the
# earlier x0.6 guess gives #252592, too dark). Neutral is
# monochrome: its light fill #14141A is invisible on the dark
# desktop and its dark fill #FAFAFA invisible in light Files, so
# neutral folders ship in two surface variants (ondark/onlight);
# every other accent ships one fill that reads on both surfaces.
# File documents are white on both surfaces, so file glyphs never
# need a surface variant (neutral glyph #14141A on white).

import colorsys

FI_H = 256            # PNG height, shadow zone included
FI_VISIBLE = 240      # visible icon height (equal for folders + files)
FI_PAD = 12           # side padding so the baked shadow fades fully
FI_FOLDER_W = 281     # 240 * 1.169 (Yaru aspect)
FI_FILE_W = 190       # 240 * 0.793
FI_SHADOW_DY = 7
FI_SHADOW_ALPHA = 70
FI_SHADOW_BLUR = 9
FI_FOLD = "#E5E7EB"   # folded corner, light gray (Yaru)
FI_FOLD_EDGE = "#D1D5DB"

# Accent light fills (v2/rn/renderer/tokens.js, accents.*.light).
FI_ACCENTS = {
    "violet": "#5B5BD6",
    "coral": "#FF6B4A",
    "teal": "#0EA5A5",
    "rose": "#E84A7A",
    "sky": "#0284C7",
    "neutral": "#14141A",
}
FI_NEUTRAL_DARK = "#FAFAFA"  # neutral folder on a dark surface

# Special folders (Ubuntu's Files emblems): the plain folder plus
# one emblem variant per standard folder.
FI_FOLDER_SPECIALS = [
    None, "desktop", "documents", "downloads", "music",
    "pictures", "videos", "public", "templates",
]
FI_FILE_KINDS = ["image", "audio", "video", "code", "document",
                 "archive", "file"]


def fi_back(front_hex):
    """Back/tab colour: the front darkened in HLS (lightness x 0.73)."""
    h = front_hex.lstrip("#")
    r, g, b = (int(h[i:i + 2], 16) / 255 for i in (0, 2, 4))
    hh, ll, ss = colorsys.rgb_to_hls(r, g, b)
    r2, g2, b2 = colorsys.hls_to_rgb(hh, ll * 0.73, ss)
    return (round(r2 * 255), round(g2 * 255), round(b2 * 255))


def fi_folder_filename(special, accent, surface):
    base = "folder" + ("" if special is None else "-" + special)
    if accent == "neutral":
        return "%s-neutral-on%s.png" % (base, surface)
    return "%s-%s.png" % (base, accent)


def fi_file_filename(kind, accent):
    return "%s-%s.png" % (kind, accent)


def _fi_cubic(p0, p1, p2, p3, n=24):
    pts = []
    for i in range(n + 1):
        t = i / n
        mt = 1 - t
        pts.append((
            mt ** 3 * p0[0] + 3 * mt * mt * t * p1[0]
            + 3 * mt * t * t * p2[0] + t ** 3 * p3[0],
            mt ** 3 * p0[1] + 3 * mt * mt * t * p1[1]
            + 3 * mt * t * t * p2[1] + t ** 3 * p3[1],
        ))
    return pts


def _folder_back_points(w, h):
    """Back piece + tab outline (1x icon space, origin top-left).

    Tab top y=6, swooping down to the body top y=22; the front body
    sits at y=41, so ~19px of back shows above it. Tab width ~37%.
    """
    pts = [(14, 6), (74, 6)]
    pts += _fi_cubic((74, 6), (94, 6), (86, 22), (105, 22))
    pts += [(w - 17, 22), (w - 6, 26), (w, 39)]
    pts += [(w, h - 17), (w - 6, h - 4), (w - 17, h)]
    pts += [(17, h), (6, h - 4), (0, h - 17)]
    pts += [(0, 23), (4, 12), (8, 8)]
    return pts


# ---------------------------------------------------------------- glyphs (100-space)
# Each takes (d, x0, y0, k, color): d is a 4x ImageDraw, (x0, y0)
# the glyph box's top-left in 4x coords, k = box/100 in 4x units.
# Coords below are in 100-space; widths are % of the box.

def _g_mountains(d, x0, y0, k, c, bg=None):
    d.ellipse([(x0 + 60 * k, y0 + 12 * k), (x0 + 78 * k, y0 + 30 * k)],
              fill=c)
    d.polygon([(x0 + 8 * k, y0 + 88 * k), (x0 + 32 * k, y0 + 42 * k),
               (x0 + 48 * k, y0 + 64 * k), (x0 + 64 * k, y0 + 38 * k),
               (x0 + 92 * k, y0 + 88 * k)], fill=c)


def _g_note(d, x0, y0, k, c, bg=None):
    d.ellipse([(x0 + 14 * k, y0 + 70 * k), (x0 + 32 * k, y0 + 88 * k)],
              fill=c)
    d.ellipse([(x0 + 62 * k, y0 + 70 * k), (x0 + 80 * k, y0 + 88 * k)],
              fill=c)
    d.rectangle([(x0 + 28 * k, y0 + 14 * k), (x0 + 33 * k, y0 + 74 * k)],
                fill=c)
    d.rectangle([(x0 + 76 * k, y0 + 14 * k), (x0 + 81 * k, y0 + 74 * k)],
                fill=c)
    d.rectangle([(x0 + 28 * k, y0 + 14 * k), (x0 + 81 * k, y0 + 26 * k)],
                fill=c)


def _g_play(d, x0, y0, k, c, bg=None):
    d.polygon([(x0 + 28 * k, y0 + 16 * k), (x0 + 28 * k, y0 + 84 * k),
               (x0 + 80 * k, y0 + 50 * k)], fill=c)


def _g_code(d, x0, y0, k, c, bg=None):
    w = max(1, round(8 * k))
    d.line([(x0 + 36 * k, y0 + 22 * k), (x0 + 14 * k, y0 + 50 * k),
            (x0 + 36 * k, y0 + 78 * k)], fill=c, width=w, joint="curve")
    d.line([(x0 + 64 * k, y0 + 22 * k), (x0 + 86 * k, y0 + 50 * k),
            (x0 + 64 * k, y0 + 78 * k)], fill=c, width=w, joint="curve")
    d.line([(x0 + 55 * k, y0 + 16 * k), (x0 + 45 * k, y0 + 84 * k)],
           fill=c, width=w)


def _g_lines(d, x0, y0, k, c, bg=None):
    for y1, y2, x2 in ((24, 31, 84), (41, 48, 84), (58, 65, 84),
                       (75, 82, 64)):
        d.rectangle([(x0 + 16 * k, y0 + y1 * k), (x0 + x2 * k, y0 + y2 * k)],
                    fill=c)


def _g_archive(d, x0, y0, k, c, bg=None):
    # Box with a lid: the lid and body are split by a gap in the
    # background colour, with a clasp bridging it.
    bg = bg or (255, 255, 255, 255)
    d.rounded_rectangle([(x0 + 14 * k, y0 + 28 * k), (x0 + 86 * k, y0 + 48 * k)],
                        radius=5 * k, fill=c)
    d.rounded_rectangle([(x0 + 18 * k, y0 + 54 * k), (x0 + 82 * k, y0 + 88 * k)],
                        radius=5 * k, fill=c)
    d.rectangle([(x0 + 14 * k, y0 + 48 * k), (x0 + 86 * k, y0 + 54 * k)],
                fill=bg)
    d.rectangle([(x0 + 44 * k, y0 + 40 * k), (x0 + 56 * k, y0 + 60 * k)],
                fill=c)


def _g_document(d, x0, y0, k, c, bg=None):
    # Small page emblem (Documents folder): the page is the glyph
    # colour; the fold and lines are the background colour, so they
    # show (an all-white page would be a blank rectangle).
    bg = bg or (255, 255, 255, 255)
    d.rounded_rectangle([(x0 + 26 * k, y0 + 12 * k), (x0 + 74 * k, y0 + 88 * k)],
                        radius=6 * k, fill=c)
    d.polygon([(x0 + 58 * k, y0 + 12 * k), (x0 + 74 * k, y0 + 12 * k),
               (x0 + 74 * k, y0 + 28 * k)], fill=bg)
    for y1, y2, x2 in ((42, 46, 66), (54, 58, 66), (66, 70, 58)):
        d.rectangle([(x0 + 34 * k, y0 + y1 * k), (x0 + x2 * k, y0 + y2 * k)],
                    fill=bg)


def _g_download(d, x0, y0, k, c, bg=None):
    d.rectangle([(x0 + 44 * k, y0 + 10 * k), (x0 + 56 * k, y0 + 56 * k)],
                fill=c)
    d.polygon([(x0 + 22 * k, y0 + 50 * k), (x0 + 78 * k, y0 + 50 * k),
               (x0 + 50 * k, y0 + 82 * k)], fill=c)
    d.rectangle([(x0 + 20 * k, y0 + 88 * k), (x0 + 80 * k, y0 + 94 * k)],
                fill=c)


def _g_film(d, x0, y0, k, c, bg=None):
    d.rounded_rectangle([(x0 + 20 * k, y0 + 24 * k), (x0 + 80 * k, y0 + 76 * k)],
                        radius=6 * k, outline=c, width=max(1, round(7 * k)))
    d.polygon([(x0 + 38 * k, y0 + 36 * k), (x0 + 38 * k, y0 + 64 * k),
               (x0 + 66 * k, y0 + 50 * k)], fill=c)


def _g_share(d, x0, y0, k, c, bg=None):
    w = max(1, round(7 * k))
    d.line([(x0 + 28 * k, y0 + 50 * k), (x0 + 72 * k, y0 + 24 * k)],
           fill=c, width=w)
    d.line([(x0 + 28 * k, y0 + 50 * k), (x0 + 72 * k, y0 + 76 * k)],
           fill=c, width=w)
    for cx, cy in ((28, 50), (72, 24), (72, 76)):
        d.ellipse([(x0 + (cx - 11) * k, y0 + (cy - 11) * k),
                   (x0 + (cx + 11) * k, y0 + (cy + 11) * k)], fill=c)


def _g_pencil(d, x0, y0, k, c, bg=None):
    # Diagonal pencil: hexagonal body + wood tip, the tip separated
    # from the body by a line in the background colour.
    bg = bg or (255, 255, 255, 255)
    d.polygon([(x0 + 30 * k, y0 + 58 * k), (x0 + 60 * k, y0 + 28 * k),
               (x0 + 72 * k, y0 + 40 * k), (x0 + 42 * k, y0 + 70 * k)],
              fill=c)
    d.polygon([(x0 + 30 * k, y0 + 58 * k), (x0 + 42 * k, y0 + 70 * k),
               (x0 + 24 * k, y0 + 80 * k)], fill=c)
    d.line([(x0 + 30 * k, y0 + 58 * k), (x0 + 42 * k, y0 + 70 * k)],
           fill=bg, width=max(1, round(3 * k)))


def _g_monitor(d, x0, y0, k, c, bg=None):
    d.rounded_rectangle([(x0 + 16 * k, y0 + 18 * k), (x0 + 84 * k, y0 + 62 * k)],
                        radius=6 * k, fill=c)
    d.rectangle([(x0 + 46 * k, y0 + 62 * k), (x0 + 54 * k, y0 + 76 * k)],
                fill=c)
    d.rectangle([(x0 + 32 * k, y0 + 76 * k), (x0 + 68 * k, y0 + 82 * k)],
                fill=c)


# Emblem on a special folder (white); file glyph (accent colour).
FI_EMBLEMS = {
    "desktop": _g_monitor,
    "documents": _g_document,
    "downloads": _g_download,
    "music": _g_note,
    "pictures": _g_mountains,
    "videos": _g_film,
    "public": _g_share,
    "templates": _g_pencil,
}
FI_FILE_GLYPHS = {
    "image": _g_mountains,
    "audio": _g_note,
    "video": _g_play,
    "code": _g_code,
    "document": _g_lines,
    "archive": _g_archive,
}


def _fi_shadow(canvas, draw_fn, w):
    """Baked soft shadow: the silhouette offset down, blurred."""
    layer = Image.new("RGBA", (w * SS, FI_H * SS), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    draw_fn(d)
    black = Image.new("RGBA", (w * SS, FI_H * SS), (0, 0, 0, 0))
    alpha = layer.split()[3].point(lambda a: a * FI_SHADOW_ALPHA // 255)
    black.putalpha(alpha)
    black = black.filter(ImageFilter.GaussianBlur(FI_SHADOW_BLUR * SS))
    canvas.alpha_composite(black, (0, FI_SHADOW_DY * SS))


def _fi_folder(front, back, special):
    """One folder PNG (canvas FI_FOLDER_W+2*PAD x FI_H)."""
    w = FI_FOLDER_W + 2 * FI_PAD
    canvas = Image.new("RGBA", (w * SS, FI_H * SS), (0, 0, 0, 0))
    ox, oy = FI_PAD * SS, 0
    back_pts = [(ox + x * SS, oy + y * SS)
                for x, y in _folder_back_points(FI_FOLDER_W, FI_VISIBLE)]

    def silhouette(d):
        d.polygon(back_pts, fill=(0, 0, 0, 255))
    _fi_shadow(canvas, silhouette, w)
    d = ImageDraw.Draw(canvas)
    d.polygon(back_pts, fill=back + (255,))
    d.rounded_rectangle(
        [(ox + 8 * SS, oy + 41 * SS),
         (ox + (FI_FOLDER_W - 8) * SS, oy + FI_VISIBLE * SS)],
        radius=15 * SS, fill=front + (255,))
    if special is not None:
        # White emblem, centred on the front body.
        size = 78
        x0 = ox + (FI_FOLDER_W / 2 - size / 2) * SS
        y0 = oy + (140 - size / 2) * SS
        FI_EMBLEMS[special](d, x0, y0, size * SS / 100,
                            (255, 255, 255, 255), front + (255,))
    return canvas.resize((w, FI_H), Image.LANCZOS)


def _fi_file(glyph_rgb):
    """One file PNG (canvas FI_FILE_W+2*PAD x FI_H). glyph None = blank."""
    w = FI_FILE_W + 2 * FI_PAD
    canvas = Image.new("RGBA", (w * SS, FI_H * SS), (0, 0, 0, 0))
    ox, oy = FI_PAD * SS, 0

    def silhouette(d):
        d.rounded_rectangle(
            [(ox, oy), (ox + FI_FILE_W * SS, oy + FI_VISIBLE * SS)],
            radius=14 * SS, fill=(0, 0, 0, 255))
    _fi_shadow(canvas, silhouette, w)
    d = ImageDraw.Draw(canvas)
    d.rounded_rectangle(
        [(ox, oy), (ox + FI_FILE_W * SS, oy + FI_VISIBLE * SS)],
        radius=14 * SS, fill=(255, 255, 255, 255))
    # Folded corner (light gray), top-right.
    fx = ox + FI_FILE_W * SS
    d.polygon([(fx - 46 * SS, oy), (fx, oy), (fx, oy + 46 * SS)],
              fill=hexrgb(FI_FOLD) + (255,))
    d.line([(fx - 46 * SS, oy + 46 * SS), (fx, oy + 46 * SS)],
           fill=hexrgb(FI_FOLD_EDGE) + (255,), width=2 * SS)
    if glyph_rgb is not None:
        size = 92
        x0 = ox + (FI_FILE_W / 2 - size / 2) * SS
        y0 = oy + (138 - size / 2) * SS
        FI_FILE_GLYPHS[glyph_rgb[0]](d, x0, y0, size * SS / 100,
                                     glyph_rgb[1] + (255,),
                                     (255, 255, 255, 255))
    return canvas.resize((w, FI_H), Image.LANCZOS)


def build_file_icons():
    """Generate the 105 file/folder PNGs under icons/file-icons/."""
    out = os.path.join(OUT, "file-icons")
    os.makedirs(out, exist_ok=True)
    # The back rule must reproduce the confirmed mockup's violet
    # back #2E2EB0 from the #5B5BD6 front (within 2 levels/channel).
    vb = fi_back(FI_ACCENTS["violet"])
    assert max(abs(a - b) for a, b in zip(vb, (46, 46, 176))) <= 2, vb
    count = 0
    for accent, front_hex in FI_ACCENTS.items():
        front = hexrgb(front_hex)
        back = fi_back(front_hex)
        surfaces = ("dark", "light") if accent == "neutral" else (None,)
        for surface in surfaces:
            f = front if surface is None or surface == "light" \
                else hexrgb(FI_NEUTRAL_DARK)
            b = back if surface is None or surface == "light" \
                else fi_back(FI_NEUTRAL_DARK)
            for special in FI_FOLDER_SPECIALS:
                name = fi_folder_filename(special, accent, surface or "dark")
                _fi_folder(f, b, special).save(os.path.join(out, name))
                count += 1
        glyph = hexrgb(front_hex)
        for kind in FI_FILE_KINDS:
            fn = FI_FILE_GLYPHS.get(kind)
            img = _fi_file((kind, glyph) if fn else None)
            img.save(os.path.join(out, fi_file_filename(kind, accent)))
            count += 1
    # Preview sheet: violet folders (plain + 8 emblems) and files,
    # on the dark desktop background, at display size.
    sheet = Image.new("RGBA", (9 * 64 + 10 * 8, 2 * 56 + 24), (6, 8, 15, 255))
    for i, special in enumerate(FI_FOLDER_SPECIALS):
        tile = Image.open(os.path.join(
            out, fi_folder_filename(special, "violet", "dark")))
        tile = tile.resize((64, 54), Image.LANCZOS)
        sheet.alpha_composite(tile, (8 + i * 72, 8))
    for i, kind in enumerate(FI_FILE_KINDS):
        tile = Image.open(os.path.join(out, fi_file_filename(kind, "violet")))
        tile = tile.resize((45, 54), Image.LANCZOS)
        sheet.alpha_composite(tile, (8 + i * 72, 72))
    sheet.convert("RGB").save(os.path.join(OUT, "preview-file-icons.png"))
    print("wrote", count, "file/folder icons to", out)


if __name__ == "__main__":
    main()

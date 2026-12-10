#!/usr/bin/env python3
"""Regenerates every launcher / splash icon from the NoteFlow web icons.
   python3 scripts/gen-icons.py            (needs Pillow)
Input : app/src/main/assets/noteflow/icons/icon-512.png and icon-maskable-512.png
Output: app/src/main/res/mipmap-*/, drawable-nodpi/splash_icon.png, play-store/icon-512.png"""
import os
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ICONS = os.path.join(ROOT, "app/src/main/assets/noteflow/icons")
RES = os.path.join(ROOT, "app/src/main/res")
BG = (31, 41, 55)   # #1F2937, the icon background

any_icon = Image.open(os.path.join(ICONS, "icon-512.png")).convert("RGBA")
maskable = Image.open(os.path.join(ICONS, "icon-maskable-512.png")).convert("RGBA")
# the web icon has semi-transparent parts (the highlighter): lay it on the background colour so every layer is opaque
_flat = Image.new("RGBA", maskable.size, BG + (255,)); _flat.alpha_composite(maskable); maskable = _flat

DENS = {"mdpi": 1, "hdpi": 1.5, "xhdpi": 2, "xxhdpi": 3, "xxxhdpi": 4}

def save(img, path):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    img.save(path, optimize=True)

def art_alpha(img, gain=2.4):
    """The drawing without its flat background: alpha = how far a pixel is from the background colour."""
    px = img.load(); w, h = img.size
    out = Image.new("RGBA", (w, h))
    po = out.load()
    for y in range(h):
        for x in range(w):
            r, g, b, a = px[x, y]
            d = max(abs(r - BG[0]), abs(g - BG[1]), abs(b - BG[2]))
            al = min(255, int(d * gain)) * a // 255
            if al <= 0:
                po[x, y] = (0, 0, 0, 0); continue
            k = al / 255.0   # un-blend the colour from the background so edges have no dark fringe
            rr = min(255, max(0, int((r - BG[0] * (1 - k)) / k)))
            gg = min(255, max(0, int((g - BG[1] * (1 - k)) / k)))
            bb = min(255, max(0, int((b - BG[2] * (1 - k)) / k)))
            po[x, y] = (rr, gg, bb, al)
    return out

def circle(img):
    m = Image.new("L", img.size, 0)
    from PIL import ImageDraw
    ImageDraw.Draw(m).ellipse((0, 0, img.size[0] - 1, img.size[1] - 1), fill=255)
    out = img.copy(); out.putalpha(m); return out

art = art_alpha(maskable)                       # colour art on transparent
mono_src = art.copy()
mp = mono_src.load()
for y in range(mono_src.size[1]):
    for x in range(mono_src.size[0]):
        r, g, b, a = mp[x, y]
        mp[x, y] = (255, 255, 255, a)           # system tints it (Android 13 themed icons)

for name, f in DENS.items():
    d = f"mipmap-{name}"
    save(any_icon.resize((int(48 * f), int(48 * f)), Image.LANCZOS), f"{RES}/{d}/ic_launcher.png")
    rnd = circle(maskable.resize((int(48 * f), int(48 * f)), Image.LANCZOS))
    save(rnd, f"{RES}/{d}/ic_launcher_round.png")
    s = int(108 * f)                            # adaptive layers are 108dp
    save(maskable.resize((s, s), Image.LANCZOS), f"{RES}/{d}/ic_launcher_foreground.png")
    save(mono_src.resize((s, s), Image.LANCZOS), f"{RES}/{d}/ic_launcher_monochrome.png")

# splash icon: art only (transparent), a bit smaller so it fits the circle the system masks it to
S = 768
sp = Image.new("RGBA", (S, S), (0, 0, 0, 0))
inner = art.resize((int(S * 0.86), int(S * 0.86)), Image.LANCZOS)
sp.alpha_composite(inner, ((S - inner.size[0]) // 2, (S - inner.size[1]) // 2))
save(sp, f"{RES}/drawable-nodpi/splash_icon.png")

os.makedirs(f"{RES}/mipmap-anydpi-v26", exist_ok=True)
xml = '''<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@color/ic_launcher_background" />
    <foreground android:drawable="@mipmap/ic_launcher_foreground" />
    <monochrome android:drawable="@mipmap/ic_launcher_monochrome" />
</adaptive-icon>
'''
for n in ("ic_launcher", "ic_launcher_round"):
    open(f"{RES}/mipmap-anydpi-v26/{n}.xml", "w").write(xml)

save(any_icon, os.path.join(ROOT, "play-store/icon-512.png"))
print("icons written")

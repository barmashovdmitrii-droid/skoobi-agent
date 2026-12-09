#!/usr/bin/env python3
"""Make the app's icons from the dog picture on skoobi.pro.

Source: art/skoobi-site-512.png, the site's own picture of Skoobi (img/skoobi-hero.png
in the site backup of 2026-12-03, 512x512, transparent background). Writes:

  res/mipmap-*dpi/ic_launcher_foreground.png  front layer of the launcher icon (108dp)
  res/mipmap-*dpi/ic_launcher_monochrome.png  one-colour layer for themed icons (108dp)
  res/drawable-*dpi/ic_stat_skoobi.png        white status bar icon (24dp)
  art/skoobi-avatar-512.png                   the icon as one square picture, for the bot

The gold background layer is a vector (res/drawable/ic_launcher_background.xml).
Run: python3 art/make-icons.py [--preview out.png]   (needs Pillow)
"""
import math
import os
import sys

from PIL import Image, ImageChops, ImageDraw, ImageFilter

HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.dirname(HERE)
SRC = Image.open(os.path.join(HERE, "skoobi-site-512.png")).convert("RGBA")

DENSITIES = {"mdpi": 1, "hdpi": 1.5, "xhdpi": 2, "xxhdpi": 3, "xxxhdpi": 4}
FACE = (257, 245)   # point between the glasses and the nose, in source pixels
EAR_SPAN = 296      # ear-to-ear width of the dog in the source, in pixels
SPAN_DP = 58        # how wide the dog is in the 108dp icon
FACE_Y_DP = 66      # where FACE sits in the 108dp icon (FACE_X is the middle, 54)
GOLD_IN = (255, 219, 156)   # same colours as ic_launcher_background.xml
GOLD_OUT = (240, 176, 88)


def place(img, px_per_dp, canvas_dp, span_dp, face_x_dp, face_y_dp):
    """Scale img and put FACE at the given point of a transparent square canvas."""
    size = round(canvas_dp * px_per_dp)
    scale = span_dp * px_per_dp / EAR_SPAN
    w = max(1, round(img.width * scale))
    small = img.resize((w, w), Image.LANCZOS)
    out = Image.new(img.mode, (size, size), 0)
    ox = round(face_x_dp * px_per_dp - FACE[0] * scale)
    oy = round(face_y_dp * px_per_dp - FACE[1] * scale)
    box = (max(-ox, 0), max(-oy, 0), min(w, size - ox), min(w, size - oy))
    out.paste(small.crop(box), (max(ox, 0), max(oy, 0)))
    return out


def light_parts(img):
    """0..255 mask of the light parts of the dog: eye whites, glasses, nose shine, tag."""
    r, g, b, a = img.split()
    lum = Image.merge("RGB", (r, g, b)).convert("L")
    return lum.point(lambda v: 0 if v < 120 else 255 if v > 170 else round((v - 120) * 255 / 50))


def nose(img):
    """0/255 mask of the black nose with its shine: the nose is darker than the fur
    (24..44 against 55); thin dark lines (outlines, the line to the mouth) are dropped."""
    dark = img.convert("L").point(lambda v: 255 if v < 50 else 0)
    solid = img.getchannel("A").point(lambda v: 255 if v > 128 else 0)
    box = Image.new("L", img.size, 0)
    ImageDraw.Draw(box).ellipse((196, 232, 320, 340), fill=255)
    m = ImageChops.multiply(ImageChops.multiply(dark, solid), box)
    m = m.filter(ImageFilter.MinFilter(11)).filter(ImageFilter.MaxFilter(11))
    shine = ImageChops.multiply(light_parts(img).point(lambda v: 255 if v > 0 else 0), box)
    m = ImageChops.lighter(m, shine)
    # The top of the nose is lit (lighter than 50 near the shine), so the mask has a step
    # there: the nose is convex, so take the convex hull of what was found.
    px = m.load()
    x0, y0, x1, y1 = m.getbbox()
    pts = []
    for y in range(y0, y1):
        xs = [x for x in range(x0, x1) if px[x, y]]
        if xs:
            pts += [(xs[0], y), (xs[-1], y)]
    pts = sorted(set(pts))

    def turn(o, a, b):
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])

    hull = []
    for seq in (pts, pts[::-1]):
        part = []
        for p in seq:
            while len(part) >= 2 and turn(part[-2], part[-1], p) <= 0:
                part.pop()
            part.append(p)
        hull += part[:-1]
    out = Image.new("L", m.size, 0)
    ImageDraw.Draw(out).polygon(hull, fill=255)
    return out


def lighter(a, b):
    return Image.composite(Image.new("L", a.size, 255), a, b)


def silhouette(img, holes):
    """Dog shape as alpha, with the given mask cut out of it."""
    a = img.getchannel("A")
    keep = Image.eval(holes, lambda v: 255 - v)
    return Image.composite(a, Image.new("L", a.size, 0), keep)


def radial(size):
    img = Image.new("RGB", (size, size))
    px = img.load()
    c = (size - 1) / 2
    rmax = math.hypot(c, c)
    for y in range(size):
        for x in range(size):
            t = min(1.0, math.hypot(x - c, y - c) / rmax)
            px[x, y] = tuple(round(GOLD_IN[i] + (GOLD_OUT[i] - GOLD_IN[i]) * t) for i in range(3))
    return img


def white_with_alpha(alpha):
    out = Image.new("RGBA", alpha.size, (255, 255, 255, 0))
    out.putalpha(alpha)
    return out


def save(img, *parts):
    path = os.path.join(APP, *parts)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    img.save(path, optimize=True)
    return path


def main():
    # Themed icon: the dog's shape with eyes and glasses cut out, and a thin gap around
    # the nose so it reads as a nose (the shine on the nose stays filled).
    n = nose(SRC)
    not_nose = ImageChops.invert(n)
    ring = ImageChops.multiply(n.filter(ImageFilter.MaxFilter(7)), not_nose)
    eyes = ImageChops.multiply(light_parts(SRC), not_nose)
    mono_src = white_with_alpha(silhouette(SRC, lighter(eyes, ring)))

    # Status bar icon: only the head, its bottom rounded along the jaw (the neck in the
    # picture is as wide as the head), and bolder holes so they show at 24dp.
    head = SRC.copy()
    keep = Image.new("L", head.size, 0)
    d = ImageDraw.Draw(keep)
    d.rectangle((0, 0, head.width, 300), fill=255)
    d.ellipse((FACE[0] - 122, 300 - 92, FACE[0] + 122, 300 + 92), fill=255)
    head.putalpha(Image.composite(head.getchannel("A"), Image.new("L", head.size, 0), keep))
    holes = lighter(light_parts(head).filter(ImageFilter.MaxFilter(9)), nose(head))
    stat_src = white_with_alpha(silhouette(head, holes))

    written = []
    for name, k in DENSITIES.items():
        written.append(save(place(SRC, k, 108, SPAN_DP, 54, FACE_Y_DP),
                            "res", f"mipmap-{name}", "ic_launcher_foreground.png"))
        written.append(save(place(mono_src, k, 108, SPAN_DP, 54, FACE_Y_DP),
                            "res", f"mipmap-{name}", "ic_launcher_monochrome.png"))
        # 24dp icon: ears (y 16) to the cut (y 392) fill 1dp..23dp, so 22/376 dp a pixel.
        written.append(save(place(stat_src, k, 24, 17.3, 11.8, 14.4),
                            "res", f"drawable-{name}", "ic_stat_skoobi.png"))

    # Bot avatar: what the launcher shows (the middle 72dp of the icon) at 512 px.
    px = 512 / 72
    full = radial(round(108 * px)).convert("RGBA")
    full.alpha_composite(place(SRC, px, 108, SPAN_DP, 54, FACE_Y_DP))
    m = round(18 * px)
    avatar = full.crop((m, m, m + 512, m + 512)).convert("RGB")
    written.append(save(avatar, "art", "skoobi-avatar-512.png"))

    for p in written:
        print(os.path.relpath(p, APP))
    if len(sys.argv) > 2 and sys.argv[1] == "--preview":
        preview(sys.argv[2])


def preview(out):
    """Launcher icon in two mask shapes, themed icon, status icon: to look at, not to ship."""
    k = 4
    view = 72 * k
    full = radial(108 * k).convert("RGBA")
    full.alpha_composite(place(SRC, k, 108, SPAN_DP, 54, FACE_Y_DP))
    shown = full.crop((18 * k, 18 * k, 90 * k, 90 * k))
    circle = Image.new("L", (view, view), 0)
    ImageDraw.Draw(circle).ellipse((0, 0, view - 1, view - 1), fill=255)
    pts = []
    for i in range(720):
        t = 2 * math.pi * i / 720
        c, s = math.cos(t), math.sin(t)
        pts.append(((abs(c) ** 0.4 * math.copysign(1, c) + 1) * view / 2,
                    (abs(s) ** 0.4 * math.copysign(1, s) + 1) * view / 2))
    squircle = Image.new("L", (view, view), 0)
    ImageDraw.Draw(squircle).polygon(pts, fill=255)

    sheet = Image.new("RGBA", (view * 4 + 80, view + 140), (36, 36, 40, 255))
    for i, mask in enumerate((circle, squircle)):
        tile = Image.new("RGBA", (view, view), (0, 0, 0, 0))
        tile.paste(shown, (0, 0), mask)
        sheet.alpha_composite(tile, (16 + i * (view + 16), 16))
    mono = Image.open(os.path.join(APP, "res", "mipmap-xxxhdpi", "ic_launcher_monochrome.png"))
    themed = Image.new("RGBA", (view, view), (0, 0, 0, 0))
    bg = Image.new("RGBA", (view, view), (217, 228, 255, 255))
    ink = Image.new("RGBA", (view, view), (24, 40, 90, 255))
    bg.paste(ink, (0, 0), mono.crop((18 * k, 18 * k, 90 * k, 90 * k)).getchannel("A"))
    themed.paste(bg, (0, 0), circle)
    sheet.alpha_composite(themed, (16 + 2 * (view + 16), 16))
    x = 16 + 3 * (view + 16)
    for name in DENSITIES:
        ic = Image.open(os.path.join(APP, "res", f"drawable-{name}", "ic_stat_skoobi.png"))
        sheet.alpha_composite(ic, (x, 24))
        big = ic.resize((ic.width * 2, ic.height * 2), Image.NEAREST)
        sheet.alpha_composite(big, (x, 140))
        x += ic.width * 2 + 8
    small = shown.resize((96, 96), Image.LANCZOS)
    tile = Image.new("RGBA", (96, 96), (0, 0, 0, 0))
    tile.paste(small, (0, 0), squircle.resize((96, 96), Image.LANCZOS))
    sheet.alpha_composite(tile, (16, view + 32))
    sheet.save(out)
    print("preview:", out)


if __name__ == "__main__":
    main()

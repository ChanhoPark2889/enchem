"""
Build transparent PNG menu icons (white glyphs) for the sidebar.
Run: python scripts/build_menu_icons.py  (from frontend/)
"""
from __future__ import annotations

import math
from pathlib import Path

from PIL import Image, ImageDraw

SIZE = 32
WHITE = (255, 255, 255, 255)


def new_canvas() -> Image.Image:
    return Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))


def save(name: str, im: Image.Image) -> None:
    out = Path(__file__).resolve().parent.parent / "menu-icons" / name
    out.parent.mkdir(parents=True, exist_ok=True)
    im.save(out, "PNG")
    print("wrote", name)


def icon_overview() -> Image.Image:
    im = new_canvas()
    d = ImageDraw.Draw(im)
    g = 4
    s = 11
    for row in range(2):
        for col in range(2):
            x = 6 + col * (s + g)
            y = 6 + row * (s + g)
            d.rounded_rectangle((x, y, x + s, y + s), radius=2, fill=WHITE)
    return im


def icon_asset() -> Image.Image:
    im = new_canvas()
    d = ImageDraw.Draw(im)
    d.rounded_rectangle((8, 7, 24, 25), radius=2, fill=WHITE)
    d.rectangle((9, 8, 23, 11), fill=WHITE)
    return im


def icon_employee() -> Image.Image:
    im = new_canvas()
    d = ImageDraw.Draw(im)
    d.ellipse((11, 6, 21, 16), fill=WHITE)
    d.chord((7, 14, 25, 28), 0, 180, fill=WHITE)
    return im


def icon_loaner() -> Image.Image:
    im = new_canvas()
    d = ImageDraw.Draw(im)
    d.arc((6, 8, 26, 24), 200, 340, fill=WHITE, width=2)
    d.polygon([(22, 10), (26, 14), (22, 18)], fill=WHITE)
    d.rectangle((8, 18, 14, 24), fill=WHITE)
    return im


def icon_location() -> Image.Image:
    im = new_canvas()
    d = ImageDraw.Draw(im)
    d.polygon([(16, 5), (24, 14), (16, 27), (8, 14)], outline=WHITE, width=2)
    d.ellipse((13, 11, 19, 17), fill=WHITE)
    return im


def icon_network() -> Image.Image:
    im = new_canvas()
    d = ImageDraw.Draw(im)
    pts = [(8, 22), (16, 8), (24, 22)]
    for p in pts:
        d.ellipse((p[0] - 3, p[1] - 3, p[0] + 3, p[1] + 3), fill=WHITE)
    d.line([(8, 22), (16, 8), (24, 22)], fill=WHITE, width=2)
    return im


def icon_account_management() -> Image.Image:
    im = new_canvas()
    d = ImageDraw.Draw(im)
    d.rounded_rectangle((6, 8, 26, 24), radius=2, outline=WHITE, width=2)
    d.line((10, 13, 22, 13), fill=WHITE, width=2)
    d.line((10, 17, 19, 17), fill=WHITE, width=2)
    d.line((10, 21, 17, 21), fill=WHITE, width=2)
    return im


def icon_account_setting() -> Image.Image:
    im = new_canvas()
    d = ImageDraw.Draw(im)
    cx, cy = 16, 16
    r_outer, r_inner = 10, 4
    for i in range(8):
        a = math.radians(i * 45 - 90)
        x1 = cx + (r_outer - 3) * math.cos(a)
        y1 = cy + (r_outer - 3) * math.sin(a)
        x2 = cx + r_outer * math.cos(a)
        y2 = cy + r_outer * math.sin(a)
        d.line([(x1, y1), (x2, y2)], fill=WHITE, width=2)
    d.ellipse((cx - r_inner, cy - r_inner, cx + r_inner, cy + r_inner), outline=WHITE, width=2)
    return im


def icon_logout() -> Image.Image:
    im = new_canvas()
    d = ImageDraw.Draw(im)
    d.rectangle((7, 9, 14, 23), outline=WHITE, width=2)
    d.line([(17, 16), (25, 16)], fill=WHITE, width=2)
    d.polygon([(25, 16), (21, 12), (21, 20)], fill=WHITE)
    return im


def main() -> None:
    pairs = [
        ("overview.png", icon_overview),
        ("asset.png", icon_asset),
        ("employee.png", icon_employee),
        ("loaner.png", icon_loaner),
        ("location.png", icon_location),
        ("network.png", icon_network),
        ("account-management.png", icon_account_management),
        ("account-setting.png", icon_account_setting),
        ("logout.png", icon_logout),
    ]
    for name, fn in pairs:
        save(name, fn())


if __name__ == "__main__":
    main()

"""Trim ITAMS.png: remove outer whitespace (matches background from image corners)."""
from __future__ import annotations

from pathlib import Path

import numpy as np
from PIL import Image


def main() -> None:
    root = Path(__file__).resolve().parent.parent
    path = root / "ITAMS.png"
    im = Image.open(path).convert("RGBA")
    w, h = im.size
    arr = np.asarray(im)

    # Background = average of four corners
    corners = np.array(
        [arr[0, 0], arr[0, w - 1], arr[h - 1, 0], arr[h - 1, w - 1]], dtype=np.int16
    )
    bg = corners[:, :3].mean(axis=0)

    rgb = arr[:, :, :3].astype(np.int16)
    alpha = arr[:, :, 3]
    diff = np.abs(rgb - bg).sum(axis=2)
    thresh = 45
    fg = (alpha >= 128) & (diff > thresh)
    if not fg.any():
        raise SystemExit("No foreground pixels found; check ITAMS.png")

    ys, xs = np.where(fg)
    min_y, max_y = int(ys.min()), int(ys.max())
    min_x, max_x = int(xs.min()), int(xs.max())
    found = int(fg.sum())

    margin = 12
    box = (
        max(0, min_x - margin),
        max(0, min_y - margin),
        min(w, max_x + margin + 1),
        min(h, max_y + margin + 1),
    )
    cropped = im.crop(box)
    cropped.save(path, optimize=True)
    print(f"Cropped {w}x{h} -> {cropped.size[0]}x{cropped.size[1]} box={box} fg_pixels={found}")


if __name__ == "__main__":
    main()

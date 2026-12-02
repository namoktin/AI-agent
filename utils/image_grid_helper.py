"""
utils/image_grid_helper.py
General-purpose visual inspection helper for dense diagrams, worksheets, charts, and board games.
Allows Python RUN_CODE scripts to crop high-resolution overlapping tiles or draw labeled coordinate grids
so ANALYZE_IMAGE can verify fine details accurately.
"""
import os
from pathlib import Path
from PIL import Image, ImageDraw


def split_tiles(image_path, rows=2, cols=2, overlap=0.08, out_dir=None):
    """Split an image into rows x cols overlapping tiles and return saved file paths."""
    src = Path(image_path)
    img = Image.open(src)
    w, h = img.size
    dst_dir = Path(out_dir) if out_dir else src.parent
    dst_dir.mkdir(parents=True, exist_ok=True)

    saved = []
    for r in range(rows):
        for c in range(cols):
            x0 = max(0, int((c / cols - overlap) * w))
            y0 = max(0, int((r / rows - overlap) * h))
            x1 = min(w, int(((c + 1) / cols + overlap) * w))
            y1 = min(h, int(((r + 1) / rows + overlap) * h))
            tile = img.crop((x0, y0, x1, y1))
            out_path = dst_dir / f"{src.stem}_tile_r{r}_c{c}.png"
            tile.save(out_path)
            saved.append(str(out_path))
    return saved


def overlay_coordinate_grid(image_path, rows=8, cols=8, out_path=None):
    """Draw a high-contrast labeled coordinate grid (rows 1..N, cols a..h) over an image."""
    src = Path(image_path)
    img = Image.open(src).convert("RGBA")
    w, h = img.size
    overlay = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)

    for c in range(1, cols):
        x = int(c * w / cols)
        draw.line([(x, 0), (x, h)], fill=(255, 0, 0, 160), width=2)
    for r in range(1, rows):
        y = int(r * h / rows)
        draw.line([(0, y), (w, y)], fill=(255, 0, 0, 160), width=2)

    for r in range(rows):
        for c in range(cols):
            label = f"{chr(ord('a') + c)}{rows - r}"
            tx = int((c + 0.08) * w / cols)
            ty = int((r + 0.08) * h / rows)
            draw.rectangle([tx - 2, ty - 2, tx + 22, ty + 14], fill=(0, 0, 0, 170))
            draw.text((tx, ty), label, fill=(255, 255, 0, 255))

    combined = Image.alpha_composite(img, overlay).convert("RGB")
    dst = Path(out_path) if out_path else (src.parent / f"{src.stem}_grid.png")
    combined.save(dst)
    return str(dst)

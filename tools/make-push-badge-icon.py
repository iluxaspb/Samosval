"""Generate the monochrome (white-on-transparent) dump-truck badge used by
push notifications and the PWA manifest.

Android renders the notification small icon ("badge") as a mask: only the
alpha channel is kept and every opaque pixel becomes white. A coloured PNG
there turns into a solid white square, which is exactly the defect this icon
fixes. So the artwork must be a white silhouette on a transparent background.

The PNG files are rasterised from the same geometry that writes the SVG, so
the two can never drift apart.

Usage: python3 tools/make-push-badge-icon.py
"""

from __future__ import annotations

import math
from pathlib import Path

from PIL import Image, ImageDraw

# Geometry lives in a 1000x1000 box. The silhouette keeps a wide margin
# because Android crops the badge into a circle and tints it, so a shape that
# fills the canvas loses its wheels.
BED = [(120, 300), (455, 330), (455, 610), (120, 610)]
BED_WALL = [(455, 330), (520, 330), (520, 610), (455, 610)]
CAB = [(545, 610), (545, 470), (620, 400), (880, 400), (880, 610)]
CHASSIS = [(120, 610), (880, 610), (880, 675), (120, 675)]
POLYGONS = [BED, BED_WALL, CAB, CHASSIS]

WHEELS = [(265, 675, 118), (770, 675, 118)]
# Cut-outs are deliberately wide: at a 20–24 px status-bar size the wheels
# should remain separate from the body and read as two wheels, not a solid bar.
HUBS = [(265, 675, 52), (770, 675, 52)]


def _circle_points(cx: float, cy: float, r: float, steps: int = 96) -> list[tuple[float, float]]:
    return [
        (cx + r * math.cos(2 * math.pi * i / steps), cy + r * math.sin(2 * math.pi * i / steps))
        for i in range(steps)
    ]


def _svg_path(points: list[tuple[float, float]]) -> str:
    head, *tail = points
    parts = [f"M{head[0]:g} {head[1]:g}"]
    parts.extend(f"L{x:g} {y:g}" for x, y in tail)
    return " ".join(parts) + " Z"


def write_svg(target: Path) -> None:
    body = [_svg_path(poly) for poly in POLYGONS]
    body.extend(_svg_path(_circle_points(cx, cy, r)) for cx, cy, r in WHEELS)
    holes = [_svg_path(_circle_points(cx, cy, r)) for cx, cy, r in HUBS]
    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000">\n'
        '  <g fill="#ffffff">\n    '
        + "\n    ".join(f'<path d="{d}"/>' for d in body)
        + "\n  </g>\n"
        '  <g fill="#000000" fill-opacity="0">\n    '
        + "\n    ".join(f'<path d="{d}"/>' for d in holes)
        + "\n  </g>\n</svg>\n"
    )
    target.write_text(svg, encoding="utf-8")


def render(size: int, supersample: int = 8) -> Image.Image:
    scale = size * supersample / 1000
    side = size * supersample
    mask = Image.new("L", (side, side), 0)
    draw = ImageDraw.Draw(mask)
    for poly in POLYGONS:
        draw.polygon([(x * scale, y * scale) for x, y in poly], fill=255)
    for cx, cy, r in WHEELS:
        draw.ellipse([(cx - r) * scale, (cy - r) * scale, (cx + r) * scale, (cy + r) * scale], fill=255)
    for cx, cy, r in HUBS:
        draw.ellipse([(cx - r) * scale, (cy - r) * scale, (cx + r) * scale, (cy + r) * scale], fill=0)
    mask = mask.resize((size, size), Image.LANCZOS)
    out = Image.new("RGBA", (size, size), (255, 255, 255, 0))
    out.putalpha(mask)
    # Colour channels stay pure white: the mask is the alpha channel only.
    return Image.merge("RGBA", (out.getchannel("R"), out.getchannel("G"), out.getchannel("B"), mask))


def main() -> None:
    icon_dir = Path(__file__).resolve().parents[1] / "working-test" / "icons"
    icon_dir.mkdir(parents=True, exist_ok=True)
    write_svg(icon_dir / "icon-monochrome.svg")
    for size in (96, 192, 512):
        render(size).save(icon_dir / f"icon-monochrome-{size}.png", optimize=True)
    print("written:", ", ".join(sorted(p.name for p in icon_dir.glob("icon-monochrome*"))))


if __name__ == "__main__":
    main()

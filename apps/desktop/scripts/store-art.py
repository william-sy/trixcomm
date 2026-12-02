#!/usr/bin/env python3
"""Microsoft Store artwork from the app icon (assets/logo.svg's bubbles and colours).

Writes msix/store-art/: app icon 300×300, poster art 9:16 (720×1080, 1440×2160) and box art 1:1
(1080×1080, 2160×2160). Needs rsvg-convert (brew install librsvg).
Run: python3 apps/desktop/scripts/store-art.py
"""
import pathlib
import subprocess

DESKTOP = pathlib.Path(__file__).resolve().parent.parent
OUT = DESKTOP / "msix" / "store-art"

DEFS = """
  <defs>
    <linearGradient id="tile" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#16233a"/><stop offset="1" stop-color="#0d1626"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.5" cy="0.42" r="0.6">
      <stop offset="0" stop-color="#1f3a63" stop-opacity="0.9"/><stop offset="1" stop-color="#0d1626" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="back" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#4b9be6"/><stop offset="1" stop-color="#2a6fc9"/>
    </linearGradient>
    <linearGradient id="front" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#5fb4f5"/><stop offset="1" stop-color="#3f93e0"/>
    </linearGradient>
  </defs>"""

# The two bubbles and the typing dots, in the icon's 1024-unit tile (they span about 210–820).
BUBBLES = """
    <path d="M300 230 H640 a90 90 0 0 1 90 90 V560 a90 90 0 0 1 -90 90 H420 L300 760 L330 650 H300 a90 90 0 0 1 -90 -90 V320 a90 90 0 0 1 90 -90 Z" fill="url(#back)"/>
    <path d="M410 340 H730 a90 90 0 0 1 90 90 V640 a90 90 0 0 1 -60 85 L800 800 L690 730 H410 a90 90 0 0 1 -90 -90 V430 a90 90 0 0 1 90 -90 Z" fill="url(#front)" fill-opacity="0.92"/>
    <g fill="#0f1b2d"><circle cx="470" cy="535" r="34"/><circle cx="570" cy="535" r="34"/><circle cx="670" cy="535" r="34"/></g>"""

FONT = "'Helvetica Neue', Helvetica, Arial, sans-serif"


def bubbles(cx: float, cy: float, size: float) -> str:
    """The bubbles centred on (cx, cy), `size` wide (they're ~610 of the 1024 units)."""
    s = size / 610
    return f'<g transform="translate({cx - 515 * s:.1f} {cy - 515 * s:.1f}) scale({s:.4f})">{BUBBLES}</g>'


def svg(w: int, h: int, body: str) -> str:
    return f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {w} {h}">{DEFS}{body}</svg>'


def background(w: int, h: int) -> str:
    return f'<rect width="{w}" height="{h}" fill="url(#tile)"/><rect width="{w}" height="{h}" fill="url(#glow)"/>'


def title(cx: float, y: float, size: float) -> str:
    return (f'<text x="{cx}" y="{y}" text-anchor="middle" font-family="{FONT}" font-weight="700" '
            f'font-size="{size:.0f}" letter-spacing="{size * 0.01:.1f}" fill="#ffffff">Trixcomm</text>')


def app_icon(n: int) -> str:
    # The icon's tile filling the square (no Dock margin), rounded as on the desktop.
    return svg(n, n, f'<rect width="{n}" height="{n}" rx="{n * 224 / 1024:.1f}" fill="url(#tile)"/>'
               f'<g transform="scale({n / 1024:.5f})">{BUBBLES}</g>')


def poster(w: int, h: int) -> str:
    return svg(w, h, background(w, h) + bubbles(w / 2, h * 0.40, w * 0.62) + title(w / 2, h * 0.72, w * 0.15))


def box(n: int) -> str:
    return svg(n, n, background(n, n) + bubbles(n / 2, n * 0.42, n * 0.48) + title(n / 2, n * 0.82, n * 0.11))


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    art = {
        "app-icon-300x300": (app_icon(300), 300, 300),
        "poster-720x1080": (poster(720, 1080), 720, 1080),
        "poster-1440x2160": (poster(1440, 2160), 1440, 2160),
        "box-1080x1080": (box(1080), 1080, 1080),
        "box-2160x2160": (box(2160), 2160, 2160),
    }
    for name, (source, w, h) in art.items():
        subprocess.run(["rsvg-convert", "-w", str(w), "-h", str(h), "-o", str(OUT / f"{name}.png")],
                       input=source.encode(), check=True)
        print(OUT / f"{name}.png")


if __name__ == "__main__":
    main()

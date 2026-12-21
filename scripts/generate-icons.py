#!/usr/bin/env python3
"""Generate crisp, supersampled PNG icons for ClickSite with zero third-party deps."""

import math
import os
import struct
import zlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT, "icons")


def encode_png(width: int, height: int, rgba: bytes) -> bytes:
    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    raw = bytearray()
    stride = width * 4
    for y in range(height):
        raw.append(0)  # Filter type 0 (None)
        raw.extend(rgba[y * stride : (y + 1) * stride])

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(bytes(raw), 9))
        + chunk(b"IEND", b"")
    )


def rounded_rect_sdf(px: float, py: float, cx: float, cy: float, hw: float, hh: float, r: float) -> float:
    dx = abs(px - cx) - (hw - r)
    dy = abs(py - cy) - (hh - r)
    outside = math.hypot(max(dx, 0.0), max(dy, 0.0))
    inside = min(max(dx, dy), 0.0)
    return outside + inside - r


def lerp(a: float, b: float, t: float) -> float:
    return a + (b - a) * t


def render_icon(size: int) -> bytes:
    ss = 4 if size <= 48 else 2
    hi = size * ss
    buf = bytearray(size * size * 4)

    for y in range(size):
        for x in range(size):
            r_acc = g_acc = b_acc = a_acc = 0.0
            for sy in range(ss):
                for sx in range(ss):
                    u = (x + (sx + 0.5) / ss) / size
                    v = (y + (sy + 0.5) / ss) / size

                    bg_d = rounded_rect_sdf(u, v, 0.5, 0.5, 0.46, 0.46, 0.22)
                    if bg_d > 0.0:
                        continue

                    # Diagonal indigo -> violet -> cyan gradient
                    t = max(0.0, min(1.0, u * 0.58 + v * 0.42))
                    if t < 0.55:
                        k = t / 0.55
                        cr = lerp(79, 99, k)
                        cg = lerp(70, 102, k)
                        cb = lerp(229, 241, k)
                    else:
                        k = (t - 0.55) / 0.45
                        cr = lerp(99, 6, k)
                        cg = lerp(102, 182, k)
                        cb = lerp(241, 212, k)

                    # Subtle top specular highlight
                    gloss = max(0.0, 1.0 - v * 2.2) * 0.14
                    cr = min(255.0, cr + 255.0 * gloss)
                    cg = min(255.0, cg + 255.0 * gloss)
                    cb = min(255.0, cb + 255.0 * gloss)

                    # Crisp white aperture corner brackets + center rounded square
                    fg = False
                    stroke = 0.072 if size >= 32 else 0.085
                    outer_d = rounded_rect_sdf(u, v, 0.5, 0.5, 0.275, 0.275, 0.09)
                    in_ring = abs(outer_d) < stroke * 0.52
                    # Cut middle gaps on all 4 sides to form camera corner brackets
                    in_gap = (abs(u - 0.5) < 0.11) or (abs(v - 0.5) < 0.11)
                    if in_ring and not in_gap:
                        fg = True

                    # Center rounded capture square
                    center_d = rounded_rect_sdf(u, v, 0.5, 0.5, 0.125, 0.125, 0.045)
                    if center_d <= 0.0:
                        fg = True

                    if fg:
                        cr, cg, cb = 255.0, 255.0, 255.0

                    r_acc += cr
                    g_acc += cg
                    b_acc += cb
                    a_acc += 255.0

            samples = ss * ss
            i = (y * size + x) * 4
            if a_acc > 0:
                buf[i] = int(round(r_acc / a_acc * 255.0))
                buf[i + 1] = int(round(g_acc / a_acc * 255.0))
                buf[i + 2] = int(round(b_acc / a_acc * 255.0))
                buf[i + 3] = int(round(a_acc / samples))

    return encode_png(size, size, bytes(buf))


def main() -> None:
    os.makedirs(OUT_DIR, exist_ok=True)
    for size in (16, 32, 48, 128):
        path = os.path.join(OUT_DIR, f"icon{size}.png")
        with open(path, "wb") as f:
            f.write(render_icon(size))
        print(f"Generated {path}")


if __name__ == "__main__":
    main()

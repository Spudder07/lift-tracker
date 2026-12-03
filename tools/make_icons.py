"""Draws the app icon (a barbell on blue) as PNGs with no dependencies. Run: python3 tools/make_icons.py"""
import struct, zlib, os

def png(path, size):
    bg, fg = (31, 95, 214), (255, 255, 255)
    s = size / 512
    rects = [  # x0, y0, x1, y1 in a 512 grid
        (96, 244, 416, 268),                      # bar
        (128, 176, 160, 336), (352, 176, 384, 336),  # inner plates
        (100, 204, 124, 308), (388, 204, 412, 308),  # outer plates
    ]
    rows = []
    for y in range(size):
        row = bytearray([0])
        for x in range(size):
            gx, gy = x / s, y / s
            hit = any(a <= gx < c and b <= gy < d for a, b, c, d in rects)
            row += bytes(fg if hit else bg)
        rows.append(bytes(row))
    raw = zlib.compress(b"".join(rows), 9)
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    data = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0)) + chunk(b"IDAT", raw) + chunk(b"IEND", b"")
    with open(path, "wb") as f:
        f.write(data)

here = os.path.join(os.path.dirname(__file__), "..", "icons")
for n in (180, 192, 512):
    png(os.path.join(here, f"icon-{n}.png"), n)

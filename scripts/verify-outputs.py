"""Verify the browser E2E outputs (tests/out/e2e) with Pillow.

Run after: node scripts/e2e-test.mjs
"""
from io import BytesIO
from pathlib import Path
import zipfile
from PIL import Image

OUT = Path(__file__).resolve().parent.parent / "tests" / "out" / "e2e"


def info(name):
    p = OUT / name
    assert p.exists(), f"missing {name}"
    im = Image.open(p)
    im.load()
    return im


def px(im, fx, fy):
    w, h = im.size
    return im.convert("RGBA").getpixel((min(w - 1, int(w * fx)), min(h - 1, int(h * fy))))


def check(cond, msg):
    assert cond, msg


# --- Scenario 1: same folder, short edge 400, keep format, recursive off -----
im = info("s1__landscape_1920x1080_400.jpg")
check(im.size == (711, 400) and im.format == "JPEG", f"s1 landscape size {im.size}")
check(not dict(im.getexif()), "s1 EXIF/GPS must be stripped")

o6 = info("s1__orientation6_400x300_400.jpg")
check(o6.size == (300, 400), f"orientation 6 should display 300x400, got {o6.size}")
tl, tr, bl, br = px(o6, .25, .25), px(o6, .75, .25), px(o6, .25, .75), px(o6, .75, .75)
check(tl[2] > 150 and tl[0] < 100, f"oriented TL should be blue-ish, got {tl}")
check(tr[0] > 180 and tr[1] < 100, f"oriented TR should be red-ish, got {tr}")
check(bl[0] > 180 and bl[1] > 150 and bl[2] < 110, f"oriented BL should be yellow-ish, got {bl}")
check(br[1] > 120 and br[0] < 110, f"oriented BR should be green-ish, got {br}")

w = info("s1__sample_640x480_400.webp")
check(w.size == (533, 400) and w.format == "WEBP", f"webp->webp {w.size} {w.format}")
a = info("s1__alpha_500x400_400.png")
check(a.size == (500, 400) and a.mode == "RGBA" and px(a, .1, .9)[3] == 0, "png alpha must be preserved")
s = info("s1__small_300x200_400.jpg")
check(s.size == (300, 200), "no-upscale should keep 300x200")
l1 = info("s1r__landscape_1920x1080_400_1.jpg")
check(l1.size == (711, 400), "second run collision file _1")

# --- Scenario 2: subfolder out, recursive, WebP, short edge 200 ------------
a = info("s2__out__alpha_500x400_200.webp")
check(a.size == (250, 200) and a.format == "WEBP", f"s2 alpha webp {a.size}")
check(a.convert("RGBA").getpixel((5, 190))[3] < 10, "webp should keep alpha")
l = info("s2__out__landscape_1920x1080_200.webp")
check(l.size == (356, 200), f"s2 landscape {l.size}")
o6 = info("s2__out__orientation6_400x300_200.webp")
check(o6.size == (200, 267), f"s2 orientation6 {o6.size}")
tl, tr = px(o6, .25, .25), px(o6, .75, .25)
check(tl[2] > 140 and tl[0] < 110, f"s2 oriented TL {tl}")
check(tr[0] > 170 and tr[1] < 120, f"s2 oriented TR {tr}")
n = info("s2__out__sub__nested_400x300_200.webp")
check(n.size == (267, 200), f"s2 nested {n.size}")
d = info("s2__out__sub__deep__alpha_copy_200.webp")
check(d.size == (250, 200), f"s2 deep alpha {d.size}")
old = info("s2__out__old_1920.jpg")
check(old.size == (400, 300), "existing output file must stay untouched")

# --- Scenario 3: mode none, keep format, suffix _clean ----------------------
a = info("s3__alpha_500x400_clean.png")
check(a.size == (500, 400) and a.mode == "RGBA" and px(a, .1, .9)[3] == 0, "s3 alpha png")
j = info("s3__orientation1_400x300_clean.jpg")
check(j.size == (400, 300) and j.format == "JPEG" and not dict(j.getexif()), "s3 jpeg keep + strip")
for i in range(3):
    name = "s3__sample_320x240_clean.png" if i == 0 else f"s3__sample_320x240_clean_{i}.png"
    p = info(name)
    check(p.size == (320, 240) and p.format == "PNG", f"{name} should be PNG 320x240, got {p.size} {p.format}")
    t, g, b, y = px(p, .25, .25), px(p, .75, .25), px(p, .25, .75), px(p, .75, .75)
    check(t[0] > 180 and t[1] < 90, f"{name} TL {t}")
    check(g[1] > 110, f"{name} TR {g}")
    check(b[2] > 160, f"{name} BL {b}")
    check(y[0] > 200 and y[1] > 160, f"{name} BR {y}")
w = info("s3__sample_640x480_clean.webp")
check(w.size == (640, 480) and w.format == "WEBP", "s3 webp keep")

# --- Scenario 4a: WASM Lanczos3 run ----------------------------------------
l4w = info("s4w__landscape_1920x1080_400.jpg")
check(l4w.size == (711, 400) and l4w.format == "JPEG" and not dict(l4w.getexif()), "s4 wasm jpeg output")
t4w = info("s4w__sample_320x240_400.png")
check(t4w.size == (320, 240) and t4w.format == "PNG", f"s4 wasm tiff->png {t4w.size}")

# --- Scenario 4b: auto (native) run, PNG output, orientation --------------
o6 = info("s4__orientation6_400x300_400.png")
check(o6.size == (300, 400) and o6.format == "PNG", f"s4 native orientation6 png {o6.size} {o6.format}")
tl, tr, bl, br = px(o6, .25, .25), px(o6, .75, .25), px(o6, .25, .75), px(o6, .75, .75)
check(tl[2] > 150 and tl[0] < 100, f"s4 oriented TL should be blue-ish, got {tl}")
check(tr[0] > 180 and tr[1] < 100, f"s4 oriented TR should be red-ish, got {tr}")
check(bl[0] > 180 and bl[1] > 150 and bl[2] < 110, f"s4 oriented BL should be yellow-ish, got {bl}")
check(br[1] > 120 and br[0] < 110, f"s4 oriented BR should be green-ish, got {br}")
l4 = info("s4__landscape_1920x1080_400.png")
check(l4.size == (711, 400) and l4.format == "PNG", f"s4 native landscape png {l4.size}")
w4 = info("s4__sample_640x480_400.png")
check(w4.size == (533, 400) and w4.format == "PNG", f"s4 webp->png {w4.size}")
a4 = info("s4__alpha_500x400_400_1.png")
check(a4.size == (500, 400) and a4.mode == "RGBA" and px(a4, .1, .9)[3] == 0, "s4 alpha png keeps alpha")
t4 = info("s4__sample_320x240_400_1.png")
check(t4.size == (320, 240) and t4.format == "PNG", f"s4 tiff->png fallback {t4.size}")

# --- Scenario 5: import-mode ZIP export ------------------------------------
zip_path = OUT / "s5-export.zip"
check(zip_path.exists(), "missing s5-export.zip")
with zipfile.ZipFile(zip_path) as z:
    check(z.testzip() is None, "zip CRC check failed")
    names = sorted(z.namelist())
    check(names == sorted([
        "alpha_500x400_400.png",
        "landscape_1920x1080_400.jpg",
        "sample_640x480_400.webp",
        "small_300x200_400.jpg",
    ]), f"zip entries unexpected: {names}")
    check(z.read("landscape_1920x1080_400.jpg")[:2] == b"\xff\xd8", "zip jpg magic")
    check(z.read("alpha_500x400_400.png")[:8] == b"\x89PNG\r\n\x1a\n", "zip png magic")
    check(z.read("sample_640x480_400.webp")[:4] == b"RIFF", "zip webp magic")
    im = Image.open(BytesIO(z.read("landscape_1920x1080_400.jpg")))
    check(im.size == (711, 400), f"zip landscape size {im.size}")
    im = Image.open(BytesIO(z.read("small_300x200_400.jpg")))
    check(im.size == (300, 200), f"zip small size {im.size}")

print("Pillow verification: all E2E outputs OK")

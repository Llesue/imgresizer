from pathlib import Path
from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parent.parent / "tests" / "fixtures"
OUT.mkdir(parents=True, exist_ok=True)


def quadrants(w, h):
    img = Image.new("RGB", (w, h), "white")
    d = ImageDraw.Draw(img)
    d.rectangle([0, 0, w // 2 - 1, h // 2 - 1], fill=(220, 30, 30))        # TL red
    d.rectangle([w // 2, 0, w - 1, h // 2 - 1], fill=(30, 160, 60))       # TR green
    d.rectangle([0, h // 2, w // 2 - 1, h - 1], fill=(30, 70, 210))       # BL blue
    d.rectangle([w // 2, h // 2, w - 1, h - 1], fill=(240, 200, 30))      # BR yellow
    return img


# 1. JPEG with EXIF Orientation=6 (rotate 90 CW to display) + GPS + Make
img = quadrants(400, 300)
exif = Image.Exif()
exif[0x010F] = "ImgResizerTest"
exif[0x0110] = "FixtureCam"
exif[0x0112] = 6
exif[0x8825] = {1: "N", 2: (31, 0, 0), 3: "E", 4: (121, 0, 0)}
img.save(OUT / "orientation6_400x300.jpg", quality=92, exif=exif)
img.save(OUT / "orientation1_400x300.jpg", quality=92)

# 2. Larger 16:9 image with noise/gradient
big = Image.new("RGB", (1920, 1080))
px = big.load()
for y in range(1080):
    for x in range(0, 1920, 8):
        r = int(255 * x / 1919)
        g = int(255 * y / 1079)
        b = 140
        for dx in range(8):
            if x + dx < 1920:
                px[x + dx, y] = (r, g, b)
exif2 = Image.Exif()
exif2[0x0112] = 1
exif2[0x9003] = "2026:12:16 10:00:00"
exif2[0x8825] = {1: "N", 2: (31, 0, 0), 3: "E", 4: (121, 0, 0)}
big.save(OUT / "landscape_1920x1080.jpg", quality=88, exif=exif2, progressive=True)

# 3. Small image for no-upscale test
small = Image.new("RGB", (300, 200), (80, 140, 200))
small.save(OUT / "small_300x200.jpg", quality=90)

# 4. PNG with alpha (left half transparent)
rgba = Image.new("RGBA", (500, 400), (0, 0, 0, 0))
d = ImageDraw.Draw(rgba)
d.rectangle([250, 0, 499, 399], fill=(230, 60, 40, 255))
d.rectangle([0, 150, 249, 249], fill=(20, 120, 220, 128))
rgba.save(OUT / "alpha_500x400.png")

# 5. WebP input
quadrants(640, 480).save(OUT / "sample_640x480.webp", quality=85)

# 6. BMP / GIF / TIFF inputs (keep mode should fall back to PNG)
quadrants(320, 240).save(OUT / "sample_320x240.bmp")
quadrants(320, 240).save(OUT / "sample_320x240.gif")
quadrants(320, 240).save(OUT / "sample_320x240.tif")

print("fixtures written to", OUT)
for p in sorted(OUT.iterdir()):
    print(f"  {p.name:28s} {p.stat().st_size:>9,d} bytes")

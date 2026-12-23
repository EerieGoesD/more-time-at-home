"""Makes every icon from the one main icon, src-tauri/icons/source-icon.png
(app_related/assets/semi_realistic_3D.txt and tauri2/app_icon_guidelines.txt).
Run: npm run tauri icon src-tauri/icons/source-icon.png
Then: python scripts/make-icons.py   (tauri icon overwrites some of these)"""
from pathlib import Path
import numpy as np
from PIL import Image, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
ICONS = ROOT / "src-tauri" / "icons"
SRC = Image.open(ICONS / "source-icon.png").convert("RGB").resize((1024, 1024), Image.LANCZOS)

# --- Windows: packaging/msix/assets -----------------------------------------
OUT = ROOT / "packaging" / "msix" / "assets"
OUT.mkdir(parents=True, exist_ok=True)

def square(size):
    return SRC.resize((size, size), Image.LANCZOS).convert("RGBA")

def wide(w, h):
    canvas = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    s = int(h * 0.8)
    canvas.paste(square(s), ((w - s) // 2, (h - s) // 2))
    return canvas

for name, size in {"Square44x44Logo": 44, "Square150x150Logo": 150, "SmallTile": 71,
                   "LargeTile": 310, "StoreLogo": 50}.items():
    square(size).save(OUT / f"{name}.png")
    for scale in (200, 400):
        square(size * scale // 100).save(OUT / f"{name}.scale-{scale}.png")
for name, (w, h) in {"Wide310x150Logo": (310, 150), "SplashScreen": (620, 300)}.items():
    wide(w, h).save(OUT / f"{name}.png")
    for scale in (200, 400):
        wide(w * scale // 100, h * scale // 100).save(OUT / f"{name}.scale-{scale}.png")
for n in (16, 24, 32, 48, 256):
    for form in ("", "altform-unplated_", "altform-lightunplated_"):
        square(n).save(OUT / f"Square44x44Logo.{form}targetsize-{n}.png")

# --- Android: the launcher shows only the middle two thirds, so the plain
# background is carried on for 256 pixels on every side ----------------------
art = np.asarray(SRC, dtype=float)
yy, xx = np.mgrid[0:1024, 0:1024] / 1023.0
terms = lambda x, y: np.stack([np.ones_like(x), x, y, x * y, x * x, y * y], -1)
edge = np.minimum.reduce([xx, yy, 1 - xx, 1 - yy]) < 0.06
fit = np.linalg.lstsq(terms(xx[edge], yy[edge]), art[edge], rcond=None)[0]
py, px = np.clip((np.mgrid[0:1536, 0:1536] - 256) / 1023.0, 0, 1)
ground = np.clip(terms(px, py) @ fit, 0, 255)
full = ground.copy()
near = np.minimum.reduce([xx, yy, 1 - xx, 1 - yy])
blend = np.clip(near / 0.05, 0, 1)[..., None]
full[256:1280, 256:1280] = art * blend + ground[256:1280, 256:1280] * (1 - blend)
front = Image.fromarray(full.astype("uint8"))
back = Image.fromarray(ground.astype("uint8"))
RES = ICONS / "android"
GEN = ROOT / "src-tauri" / "gen" / "android" / "app" / "src" / "main" / "res"
cy, cx = np.mgrid[0:1024, 0:1024] - 511.5
round_mask = Image.fromarray((np.hypot(cx, cy) <= 511).astype("uint8") * 255)
for density, k in {"mdpi": 1, "hdpi": 1.5, "xhdpi": 2, "xxhdpi": 3, "xxxhdpi": 4}.items():
    a, b = int(108 * k), int(48 * k)
    for res in (RES, GEN):
        d = res / f"mipmap-{density}"
        d.mkdir(parents=True, exist_ok=True)
        front.resize((a, a), Image.LANCZOS).convert("RGBA").save(d / "ic_launcher_foreground.png")
        back.resize((a, a), Image.LANCZOS).save(d / "ic_launcher_background.png")
        mid = front.crop((192, 192, 1344, 1344))
        mid.resize((b, b), Image.LANCZOS).convert("RGBA").save(d / "ic_launcher.png")
        r = mid.resize((1024, 1024), Image.LANCZOS).convert("RGBA")
        r.putalpha(round_mask)
        r.resize((b, b), Image.LANCZOS).save(d / "ic_launcher_round.png")

# --- iPhone and iPad: no see-through pixels at all ---------------------------
APPLE = ROOT / "src-tauri" / "gen" / "apple" / "Assets.xcassets" / "AppIcon.appiconset"
for d in (ICONS / "ios", APPLE):
    for f in d.glob("*.png"):
        SRC.resize(Image.open(f).size, Image.LANCZOS).save(f)

# --- Mac: an 820 body with smooth corners and a soft shadow ------------------
def mac():
    big = 2048
    y, x = (np.mgrid[0:big, 0:big] + 0.5) / 2 - 512
    body = (np.abs(x) / 410) ** 5 + (np.abs(y) / 410) ** 5 <= 1
    mask = Image.fromarray(body.astype("uint8") * 255).resize((1024, 1024), Image.LANCZOS)
    shadow = Image.new("L", (1024, 1024), 0)
    shadow.paste(mask, (0, 10))
    shadow = shadow.filter(ImageFilter.GaussianBlur(13)).point(lambda v: int(v * 0.34))
    out = Image.new("RGBA", (1024, 1024), (0, 0, 0, 0))
    out.putalpha(shadow)
    plate = Image.new("RGBA", (1024, 1024), (0, 0, 0, 0))
    plate.paste(SRC.resize((820, 820), Image.LANCZOS), (102, 102))
    plate.putalpha(mask)
    return Image.alpha_composite(out, plate)

m = mac()
m.save(ICONS / "icon.icns", append_images=[m.resize((s, s), Image.LANCZOS) for s in (16, 32, 64, 128, 256, 512)])
print("icons made")

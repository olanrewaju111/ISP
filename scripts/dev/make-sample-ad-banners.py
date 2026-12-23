#!/usr/bin/env python3
"""Generate the three sample captive-portal ad banners (uploaded assets, NOT
external URLs). 1200x675 (16:9), on-brand gradients, bold readable copy."""
from PIL import Image, ImageDraw, ImageFont, ImageFilter
import os

OUT = "/home/z/my-project/public/uploads/ads"
os.makedirs(OUT, exist_ok=True)
W, H = 1200, 675

BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
BOOK = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
f_hero = ImageFont.truetype(BOLD, 72)
f_hero2 = ImageFont.truetype(BOLD, 56)
f_sub = ImageFont.truetype(BOOK, 30)
f_cta = ImageFont.truetype(BOLD, 26)
f_brand = ImageFont.truetype(BOLD, 24)
f_tag = ImageFont.truetype(BOOK, 18)

def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))

def gradient(c1, c2, c3):
    img = Image.new("RGB", (W, H))
    px = img.load()
    for y in range(H):
        for x in range(W):
            t = (x / W * 0.55) + (y / H * 0.45)
            c = lerp(c1, c2, min(1.0, t * 1.6)) if t < 0.62 else lerp(c2, c3, (t - 0.62) / 0.38)
            px[x, y] = c
    return img

def decor(img, spots, base=(255, 255, 255)):
    layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    for (cx, cy, r, alpha) in spots:
        d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=base + (alpha,))
    layer = layer.filter(ImageFilter.GaussianBlur(2))
    img.paste(Image.alpha_composite(img.convert("RGBA"), layer).convert("RGB"), (0, 0))
    return img

def cta_pill(d, x, y, text, fill, textcol):
    tw = d.textlength(text, font=f_cta)
    d.rounded_rectangle([x, y, x + tw + 56, y + 58], radius=29, fill=fill)
    d.text((x + 28, y + 14), text, font=f_cta, fill=textcol)

def wifi_glyph(d, cx, cy, r, col, width=10):
    for i, k in enumerate([1.0, 0.68, 0.36]):
        d.arc([cx - r * k, cy - r * k * 0.9, cx + r * k, cy + r * k * 1.1],
              start=215, end=325, fill=col, width=width)
    d.ellipse([cx - 8, cy + r * 0.14 - 8, cx + 8, cy + r * 0.14 + 8], fill=col)

def banner(fname, c1, c2, c3, accent, kicker, line1, line2, sub, cta, glyph_col):
    img = gradient(c1, c2, c3)
    img = decor(img, [(1010, 90, 190, 40), (1140, 300, 120, 30), (180, 600, 230, 26), (560, 720, 160, 22)])
    d = ImageDraw.Draw(img)
    wifi_glyph(d, 1062, 128, 64, glyph_col)
    # brand row
    d.text((70, 56), "myWorldConnect WiFi", font=f_brand, fill=glyph_col)
    d.text((70, 92), "Operated by Heedfx Limited · FreeRADIUS-secured network", font=f_tag, fill=(255, 255, 255, 255) if False else lerp(glyph_col, (255, 255, 255), 0.35))
    # kicker chip
    kw = d.textlength(kicker, font=f_cta)
    d.rounded_rectangle([70, 168, 70 + kw + 40, 224], radius=28, fill=accent)
    d.text((90, 181), kicker, font=f_cta, fill=(255, 255, 255))
    # headline
    d.text((70, 262), line1, font=f_hero, fill=(255, 255, 255))
    d.text((70, 356), line2, font=f_hero2, fill=lerp((255, 255, 255), accent, 0.25))
    # subline
    d.text((70, 470), sub, font=f_sub, fill=lerp((255, 255, 255), (20, 40, 60), 0.18))
    # CTA
    cta_pill(d, 70, 560, cta, (255, 255, 255), lerp(c2, (10, 30, 50), 0.55))
    # side ribbon
    d.rounded_rectangle([W - 44, 120, W - 20, 560], radius=12, fill=accent + (int(255),) if False else accent)
    img.save(os.path.join(OUT, fname), "PNG")
    print("saved", fname)

# 1. Weekend doubler — sky/cyan
banner("ad-weekend-doubler.png",
       (12, 74, 140), (14, 116, 180), (34, 197, 210), (255, 176, 32),
       "WEEKEND SPECIAL", "Double data on", "every Day Pass.",
       "Buy any day pass Saturday or Sunday and the allowance is doubled — automatically.",
       "BUY A DAY PASS", (240, 250, 255))

# 2. Home fiber launch — teal/emerald
banner("ad-home-fiber.png",
       (4, 60, 66), (13, 116, 105), (52, 211, 153), (255, 205, 66),
       "NOW AVAILABLE", "Heedfx Home Fiber.", "20 Mbps from NGN 8,500/mo.",
       "Unlimited household internet with fair-usage transparency and zero throttling surprises.",
       "SIGN UP AT THE PORTAL", (236, 255, 250))

# 3. Refer & earn — amber/orange
banner("ad-refer-earn.png",
       (146, 64, 14), (234, 88, 12), (251, 191, 36), (255, 255, 255),
       "REFER & EARN", "Give 1 GB,", "get 1 GB free.",
       "Invite a friend to any Heedfx hotspot — you both get 1 GB credited instantly.",
       "ASK AN AGENT HOW", (255, 248, 235))

print("done")

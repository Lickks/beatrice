from collections import deque
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageChops

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "generated-images" / "beatrice-pack"
OUT.mkdir(parents=True, exist_ok=True)

HERO_SRC_PATH = ROOT / "generated-images/beatrice-refs/v3/01b-hero-looking-down.png"
HERO = Image.open(HERO_SRC_PATH).convert("RGBA")
ICON = Image.open(ROOT / "generated-images/beatrice-refs/v2/02-icon-red-correct.png").convert("RGBA")
CHIBI = Image.open(ROOT / "generated-images/beatrice-refs/v2/03-chibi-correct.png").convert("RGBA")
ISLAND = Image.open(ROOT / "generated-images/beatrice-refs/v3/05-island-faceless-hair.png").convert("RGBA")


def fit_cover(im, size, focus=(0.5, 0.42)):
    tw, th = size
    iw, ih = im.size
    scale = max(tw / iw, th / ih)
    nw = max(1, int(round(iw * scale)))
    nh = max(1, int(round(ih * scale)))
    resized = im.resize((nw, nh), Image.Resampling.LANCZOS)
    cx, cy = focus
    left = int(round(cx * nw - tw / 2))
    top = int(round(cy * nh - th / 2))
    left = max(0, min(left, nw - tw))
    top = max(0, min(top, nh - th))
    return resized.crop((left, top, left + tw, top + th))


def fit_contain(im, size, bg=(0, 0, 0, 0), pad=0.04):
    tw, th = size
    canvas = Image.new("RGBA", size, bg)
    iw, ih = im.size
    scale = min((tw * (1 - 2 * pad)) / iw, (th * (1 - 2 * pad)) / ih)
    nw = max(1, int(round(iw * scale)))
    nh = max(1, int(round(ih * scale)))
    resized = im.resize((nw, nh), Image.Resampling.LANCZOS)
    x = (tw - nw) // 2
    y = (th - nh) // 2
    canvas.alpha_composite(resized, (x, y))
    return canvas


def circle_crop(im, size):
    base = fit_cover(im, size, focus=(0.5, 0.38))
    mask = Image.new("L", size, 0)
    ImageDraw.Draw(mask).ellipse((0, 0, size[0] - 1, size[1] - 1), fill=255)
    out = Image.new("RGBA", size, (0, 0, 0, 0))
    out.paste(base, (0, 0), mask)
    return out


def remove_near_black_bg(im, thr=14):
    im = im.convert("RGBA")
    w, h = im.size
    px = im.load()
    mask = Image.new("L", (w, h), 0)
    mp = mask.load()
    for y in range(h):
        for x in range(w):
            r, g, b, _a = px[x, y]
            mp[x, y] = 0 if r <= thr and g <= thr and b <= thr else 255
    mask = mask.filter(ImageFilter.MaxFilter(3)).filter(ImageFilter.GaussianBlur(0.8))
    out = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    out.paste(im, (0, 0), mask)
    return out


def refine_hero_cutout(src: Image.Image, rembg_cut: Image.Image) -> Image.Image:
    """isnet-anime 主体 + 红金道具回填 + 去黑场/金框残渣 → 真透明立绘。"""
    src = src.convert("RGBA")
    rembg_cut = rembg_cut.convert("RGBA")
    if rembg_cut.size != src.size:
        rembg_cut = rembg_cut.resize(src.size, Image.Resampling.LANCZOS)

    arr = np.array(src)
    h, w = arr.shape[:2]
    rgb = arr[..., :3].astype(np.float32)
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    mx = rgb.max(axis=2)
    mn = rgb.min(axis=2)
    sat = np.where(mx > 1e-6, (mx - mn) / np.maximum(mx, 1), 0)
    val = mx / 255.0

    near_black = (mx <= 30) & (sat < 0.38)
    darkish = (mx <= 58) & (sat < 0.30)
    red_petal = (r > 85) & (r > g * 1.22) & (r > b * 1.30) & (sat > 0.26) & (val > 0.16)
    gold = (r > 85) & (g > 50) & (b < 130) & ((r + g) > b * 2.0) & (sat > 0.22) & (val > 0.22)

    a0 = np.array(rembg_cut.getchannel("A")).astype(np.float32)
    a = a0.copy()
    a[near_black & (a0 < 215)] = 0
    a[darkish & (a0 < 150)] = 0
    a = np.where(a0 > 175, np.maximum(a, np.minimum(255, a0 * 1.12)), a)

    prop = (red_petal | gold) & ~near_black
    prop_u8 = prop.astype(np.uint8)
    visited = np.zeros((h, w), dtype=bool)
    keep_prop = np.zeros((h, w), dtype=bool)
    ys, xs = np.where(prop)
    for y0, x0 in zip(ys, xs):
        if visited[y0, x0]:
            continue
        q = deque([(y0, x0)])
        visited[y0, x0] = True
        comp = []
        touch_border = False
        minx = maxx = x0
        miny = maxy = y0
        while q:
            y, x = q.popleft()
            comp.append((y, x))
            if x <= 2 or y <= 2 or x >= w - 3 or y >= h - 3:
                touch_border = True
            if x < minx:
                minx = x
            if x > maxx:
                maxx = x
            if y < miny:
                miny = y
            if y > maxy:
                maxy = y
            for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (1, -1), (-1, 1), (-1, -1)):
                ny, nx = y + dy, x + dx
                if 0 <= ny < h and 0 <= nx < w and not visited[ny, nx] and prop_u8[ny, nx]:
                    visited[ny, nx] = True
                    q.append((ny, nx))
        bw = maxx - minx + 1
        bh = maxy - miny + 1
        area = len(comp)
        frame_like = touch_border and (bh > h * 0.35 or bw > w * 0.18 or area > 8000)
        edge_strip = touch_border and (
            (minx < w * 0.04 and bw < w * 0.12) or (maxx > w * 0.96 and bw < w * 0.12)
        )
        if frame_like or edge_strip or area < 8:
            continue
        for y, x in comp:
            keep_prop[y, x] = True

    prop_img = Image.fromarray(keep_prop.astype(np.uint8) * 255, "L").filter(ImageFilter.MaxFilter(3))
    keep_prop = np.array(prop_img) > 0
    prop_alpha = np.clip((val - 0.12) / 0.5, 0, 1) * 255 * keep_prop
    a = np.maximum(a, prop_alpha)

    mask = Image.fromarray(np.clip(a, 0, 255).astype(np.uint8), "L")
    mask = mask.filter(ImageFilter.MaxFilter(3)).filter(ImageFilter.MinFilter(3))
    mask = mask.filter(ImageFilter.GaussianBlur(0.6))
    a2 = np.array(mask).astype(np.float32)
    a2[near_black & (a2 < 185)] = 0
    a2[a2 < 10] = 0

    strong = a2 > 200
    if strong.any():
        body_img = Image.fromarray(strong.astype(np.uint8) * 255, "L").filter(ImageFilter.MaxFilter(21))
        body = np.array(body_img) > 0
        allowed = body | keep_prop
        border_band = np.zeros_like(a2, dtype=bool)
        band = int(min(w, h) * 0.06)
        border_band[:band, :] = True
        border_band[-band:, :] = True
        border_band[:, :band] = True
        border_band[:, -band:] = True
        kill = (~allowed) | (border_band & (~keep_prop) & (a2 < 230) & (~strong))
        kill &= ~strong
        a2[kill] = 0

    out = arr.copy()
    out[..., 3] = np.clip(a2, 0, 255).astype(np.uint8)
    zero = out[..., 3] == 0
    out[zero, 0:3] = 0
    semi = (out[..., 3] > 0) & (out[..., 3] < 110)
    dark_rgb = mx <= 42
    out[..., 3] = np.where(
        semi & dark_rgb,
        (out[..., 3].astype(np.float32) * 0.2).astype(np.uint8),
        out[..., 3],
    )
    zero = out[..., 3] < 8
    out[zero, 3] = 0
    out[zero, 0:3] = 0
    return Image.fromarray(out, "RGBA")


def cut_hero_transparent(src: Image.Image, cache_path: Path) -> Image.Image:
    """优先复用缓存；否则 rembg(isnet-anime)+refine。无 rembg 时回退 near-black 抠图。"""
    src = src.convert("RGBA")
    if cache_path.exists() and cache_path.stat().st_mtime >= HERO_SRC_PATH.stat().st_mtime:
        cached = Image.open(cache_path).convert("RGBA")
        if cached.size == src.size:
            a = np.array(cached.getchannel("A"))
            if (a == 0).mean() > 0.05:
                print("reuse transparent hero cache", cache_path.name)
                return cached

    rembg_path = OUT / "hero-cut-isnet-anime.png"
    rembg_cut = None
    if rembg_path.exists() and rembg_path.stat().st_mtime >= HERO_SRC_PATH.stat().st_mtime:
        rembg_cut = Image.open(rembg_path).convert("RGBA")
        print("reuse rembg cut", rembg_path.name)
    else:
        try:
            from rembg import new_session, remove

            print("running rembg isnet-anime…")
            session = new_session("isnet-anime")
            rembg_cut = remove(src, session=session)
            rembg_cut.save(rembg_path)
            print("saved", rembg_path.relative_to(ROOT))
        except Exception as e:
            print("rembg unavailable, fallback near-black:", type(e).__name__, e)
            rembg_cut = None

    if rembg_cut is None:
        out = remove_near_black_bg(src, thr=18)
    else:
        out = refine_hero_cutout(src, rembg_cut)
    out.save(cache_path)
    print("saved", cache_path.relative_to(ROOT), out.size)
    return out


def save(im, path, fmt=None, quality=92):
    path = Path(path)
    if not path.is_absolute():
        path = ROOT / path
    path.parent.mkdir(parents=True, exist_ok=True)
    if fmt is None:
        ext = path.suffix.lower()
        if ext in {".jpg", ".jpeg"}:
            fmt = "JPEG"
        elif ext == ".webp":
            fmt = "WEBP"
        else:
            fmt = "PNG"
    if fmt == "JPEG":
        bg = Image.new("RGB", im.size, (0, 0, 0))
        if im.mode == "RGBA":
            bg.paste(im, mask=im.split()[-1])
            im2 = bg
        else:
            im2 = im.convert("RGB")
        im2.save(path, format="JPEG", quality=quality, optimize=True)
    elif fmt == "WEBP":
        # 登录/splash 立绘需要 alpha；lossy webp 保留透明通道。
        im.save(path, format="WEBP", quality=quality, method=6)
    else:
        im.save(path, format="PNG", optimize=True)
    print("saved", path.relative_to(ROOT), im.size)


def split_chibi_three(im):
    im_t = remove_near_black_bg(im, thr=12)
    w, h = im_t.size
    parts = []
    for i in range(3):
        left = int(i * w / 3)
        right = int((i + 1) * w / 3)
        crop = im_t.crop((left, 0, right, h))
        bbox = crop.getbbox()
        if bbox:
            crop = crop.crop(bbox)
        parts.append(crop)
    return parts


def chibi_to_size(part, size):
    return fit_contain(part, size, bg=(0, 0, 0, 0), pad=0.06)


def main():
    save(HERO, OUT / "hero-source.png")
    save(ICON, OUT / "icon-source.png")
    save(ISLAND, OUT / "island-source.png")

    # 登录/splash 用真透明立绘：无图内黑场，叠在页面纯平底上。
    HERO_T = cut_hero_transparent(HERO, OUT / "hero-cut-refined.png")
    save(HERO_T, OUT / "hero-source-transparent.png")

    neutral, success, failure = split_chibi_three(CHIBI)
    for name, im in [("neutral", neutral), ("success", success), ("failure", failure)]:
        save(im, OUT / f"chibi-{name}-raw.png")

    # desktop login / splash / share
    save(fit_cover(HERO_T, (934, 934), focus=(0.52, 0.42)), "client/apps/desktop/src/renderer/assets/login/hero.png")
    save(fit_cover(HERO_T, (1868, 1868), focus=(0.52, 0.42)), "client/apps/desktop/src/renderer/assets/login/hero@2x.png")
    save(fit_cover(HERO_T, (914, 914), focus=(0.52, 0.40)), "client/apps/desktop/src/renderer/assets/splash/illustration.webp", fmt="WEBP")
    share = fit_cover(ICON, (1024, 1024), focus=(0.5, 0.4))
    save(share, "client/apps/desktop/src/renderer/assets/cindy-share-character.jpg", fmt="JPEG", quality=93)
    save(share, "client/apps/mobile/assets/share/cindy-share-character.jpg", fmt="JPEG", quality=93)

    # avatars
    save(circle_crop(ICON, (74, 74)), "client/apps/desktop/src/renderer/assets/cindy-avatar-account.png")
    save(circle_crop(ICON, (100, 100)), "client/apps/desktop/src/renderer/assets/cindy-avatar-lockup.png")
    head = circle_crop(ICON, (200, 200))
    save(head, "client/apps/desktop/src/renderer/assets/head-image-light.png")
    save(head, "client/apps/desktop/src/renderer/assets/head-image-dark.png")

    # chibi
    for label, src in [("neutral", neutral), ("success", success), ("failure", failure)]:
        for scale, sz in [("", 280), ("@2x", 560), ("@3x", 840)]:
            save(
                chibi_to_size(src, (sz, sz)),
                f"client/apps/desktop/src/renderer/assets/login/chibi/chibi-{label}{scale}.png",
            )

    # island
    island_t = remove_near_black_bg(ISLAND, thr=14)
    island_128 = fit_contain(island_t, (128, 128), pad=0.02)
    save(island_128, "client/apps/desktop/src/renderer/assets/agent-island-cindy.png")
    save(island_128, "client/apps/desktop/native/agent-island/mascots/cindy.png")

    # icons
    icon_master = fit_cover(ICON, (1024, 1024), focus=(0.5, 0.38))
    save(icon_master, "client/apps/desktop/resources/icon-master-1024.png")
    icon512 = icon_master.resize((512, 512), Image.Resampling.LANCZOS)
    save(icon512, "client/apps/desktop/resources/icon.png")
    save(icon512, "client/apps/desktop/resources/icon-dock.png")
    save(icon_master, "client/apps/desktop/resources/bgicon.jpg", fmt="JPEG", quality=93)
    save(icon_master.resize((2048, 2048), Image.Resampling.LANCZOS), "client/apps/desktop/resources/macicon.jpg", fmt="JPEG", quality=93)

    # mobile icons
    save(icon_master, "client/apps/mobile/assets/icon.png")
    save(icon_master, "client/apps/mobile/assets/splash-icon.png")
    save(icon_master.resize((512, 512), Image.Resampling.LANCZOS), "client/apps/mobile/assets/android-icon-foreground.png")
    bw = icon_master.convert("L").point(lambda p: 255 if p > 40 else 0).resize((512, 512), Image.Resampling.LANCZOS)
    mono = Image.new("RGBA", (512, 512), (255, 255, 255, 0))
    mono.putalpha(bw)
    save(mono, "client/apps/mobile/assets/android-icon-monochrome.png")
    save(icon_master.resize((48, 48), Image.Resampling.LANCZOS), "client/apps/mobile/assets/favicon.png")

    # mobile splash
    splash708 = fit_cover(HERO_T, (708, 708), focus=(0.52, 0.40))
    save(splash708, "client/apps/mobile/assets/splash/cindy-splash-illustration.webp", fmt="WEBP")
    fade = splash708.copy()
    w, h = fade.size
    grad = Image.new("L", (1, h), 0)
    for y in range(h):
        if y < h * 0.55:
            v = 255
        else:
            t = (y - h * 0.55) / (h * 0.45)
            v = int(255 * (1 - t) * 0.85 + 255 * 0.15)
        grad.putpixel((0, y), max(0, min(255, v)))
    grad = grad.resize((w, h))
    r, g, b, a = fade.split()
    fade = Image.merge("RGBA", (r, g, b, ImageChops.multiply(a, grad)))
    save(fade, "client/apps/mobile/assets/splash/cindy-splash-illustration-fade.webp", fmt="WEBP")

    # mobile login heroes（真透明，叠页面底）
    for size, path in [
        ((750, 902), "client/apps/mobile/assets/login/login-hero@2x.png"),
        ((1125, 1353), "client/apps/mobile/assets/login/login-hero@3x.png"),
        ((482, 579), "client/apps/mobile/assets/login/login-hero-pad-landscape.png"),
        ((964, 1158), "client/apps/mobile/assets/login/login-hero-pad-landscape@2x.png"),
        ((546, 657), "client/apps/mobile/assets/login/login-hero-pad-portrait.png"),
        ((1092, 1314), "client/apps/mobile/assets/login/login-hero-pad-portrait@2x.png"),
    ]:
        save(fit_cover(HERO_T, size, focus=(0.52, 0.40)), path)

    # github social
    social = Image.new("RGB", (1280, 640), (12, 10, 14))
    char = fit_cover(ICON, (640, 640), focus=(0.5, 0.38)).convert("RGB")
    social.paste(char, (40, 0))
    save(social, "client/.github/assets/cindy-social-preview.png")

    # Windows 任务栏/主窗图标：圆角必须画进资源本身。
    # 禁止用 Pillow 直接写 icon.ico（会掉成单档 16x16 且无圆角）。
    # 正式链路走 apps/desktop/scripts/generate-win-ico.mjs（16..256 多档 BMP + 圆角遮罩）。
    import subprocess

    win_ico_script = ROOT / "client/apps/desktop/scripts/generate-win-ico.mjs"
    if win_ico_script.exists():
        master_png = ROOT / "client/apps/desktop/resources/icon-master-1024.png"
        print("running", win_ico_script.relative_to(ROOT))
        subprocess.run(
            ["node", str(win_ico_script), str(master_png)],
            check=True,
            cwd=str(ROOT / "client/apps/desktop"),
        )
    else:
        print("WARN: generate-win-ico.mjs missing; skip rounded icon.ico")

    icns_path = ROOT / "client/apps/desktop/resources/icon.icns"
    try:
        icon_master.save(icns_path, format="ICNS")
        print("saved icns", icns_path.stat().st_size)
    except Exception as e:
        print("ICNS skip:", e)

    print("ALL ASSET EXPORT DONE")


if __name__ == "__main__":
    main()

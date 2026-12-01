# 固定镜头循环视频：底图不动，只叠加环境元素。所有运动都是周期 T 的整数倍，首尾无缝。
import sys, subprocess, math, numpy as np
from PIL import Image, ImageDraw, ImageFilter
S = sys.argv[1]; OUT = sys.argv[2]; NF = int(sys.argv[3]) if len(sys.argv) > 3 else 288
W, H, FPS, T = 2304, 1440, 24, 288
FF = 'tools/node_modules/@ffmpeg-installer/linux-x64/ffmpeg'
rng = np.random.default_rng({'window': 1, 'studio': 2, 'dream': 3}[S])
base = np.asarray(Image.open(f'base-{S}.png').convert('RGB')).astype(np.float32)
M = np.load('masks.npz')
TAU = 2 * math.pi

BF = [Image.open(f'bf-sprite-{i}.png') for i in (1, 2)]
def butterfly(size):
    b = BF[int(rng.integers(0, 2))]; return b.resize((int(b.width * size / b.height), size), Image.LANCZOS)
def butterfly_old(size):
    s = 4; c = size * s; im = Image.new('RGBA', (c * 2, c * 2)); d = ImageDraw.Draw(im); o = c
    for sx in (-1, 1):  # 上翅大、下翅小
        d.ellipse((o + sx * c * 0.05 - (c * 0.9 if sx < 0 else 0), o - c * 0.75, o + sx * c * 0.05 + (c * 0.9 if sx > 0 else 0), o + c * 0.05), fill=(255, 205, 90, 235))
        d.ellipse((o + sx * c * 0.05 - (c * 0.6 if sx < 0 else 0), o - c * 0.05, o + sx * c * 0.05 + (c * 0.6 if sx > 0 else 0), o + c * 0.6), fill=(255, 180, 60, 225))
    d.ellipse((o - c * 0.06, o - c * 0.55, o + c * 0.06, o + c * 0.45), fill=(120, 70, 20, 255))
    im = im.resize((size * 2, size * 2), Image.LANCZOS)
    g = im.split()[3].filter(ImageFilter.GaussianBlur(size * 0.35)).point(lambda v: int(v * 0.8))
    glow = Image.new('RGBA', im.size, (255, 220, 120, 0)); glow.putalpha(g)
    return Image.alpha_composite(glow, im)

def dot(r, col):
    n = int(r * 6) | 1; y, x = np.mgrid[:n, :n] - n // 2; a = np.exp(-(x * x + y * y) / (2 * (r * 0.9) ** 2))
    im = np.zeros((n, n, 4), np.uint8); im[..., :3] = col; im[..., 3] = np.clip(a * 255, 0, 255)
    return Image.fromarray(im, 'RGBA')

def petal(size):
    c = size * 4; im = Image.new('RGBA', (c, c)); d = ImageDraw.Draw(im)
    d.ellipse((c * 0.2, c * 0.05, c * 0.8, c * 0.95), fill=(175, 25, 35, 230)); d.ellipse((c * 0.32, c * 0.2, c * 0.62, c * 0.7), fill=(205, 45, 55, 200))
    return im.resize((size, size), Image.LANCZOS)

def box(x0, x1, y0, y1): return lambda: (rng.uniform(x0, x1) * W, rng.uniform(y0, y1) * H)

def make_butterflies(n, region, smin, smax):
    out = []
    for _ in range(n):
        x, y = region(); sz = int(rng.uniform(smin, smax))
        out.append(dict(x=x, y=y, spr=butterfly(sz), sz=sz, ax=rng.uniform(40, 140), ay=rng.uniform(25, 80),
                        kx=int(rng.integers(1, 3)), ky=int(rng.integers(1, 4)), px=rng.uniform(0, TAU), py=rng.uniform(0, TAU),
                        flap=int(rng.integers(30, 48)), pf=rng.uniform(0, TAU), tilt=rng.uniform(-25, 25)))
    return out

def draw_butterfly(L, b, t):
    u = t / T; x = b['x'] + b['ax'] * math.sin(TAU * b['kx'] * u + b['px']); y = b['y'] + b['ay'] * math.sin(TAU * b['ky'] * u + b['py'])
    k = 0.3 + 0.7 * abs(math.cos(TAU * b['flap'] * u / 2 + b['pf']))  # 扇翅：横向压缩
    w2 = max(2, int(b['spr'].width * k)); spr = b['spr'].resize((w2, b['spr'].height), Image.BILINEAR)
    spr = spr.rotate(b['tilt'] + 8 * math.sin(TAU * b['ky'] * u + b['py']), resample=Image.BILINEAR, expand=True)
    L.alpha_composite(spr, (int(x - spr.width / 2), int(y - spr.height / 2)))

def make_motes(n, region, rise, rmin, rmax, col):
    return [dict(x=region()[0], y0=rng.uniform(0, 1), y1=rng.uniform(*rise[0]) * H, y2=rng.uniform(*rise[1]) * H, f=rng.uniform(0, 1),
                 laps=int(rng.integers(1, 3)), wob=rng.uniform(5, 25), kw=int(rng.integers(1, 4)), pw=rng.uniform(0, TAU),
                 tw=int(rng.integers(3, 9)), pt=rng.uniform(0, TAU), spr=dot(rng.uniform(rmin, rmax), col)) for _ in range(n)]

def draw_mote(L, m, t):  # 从 y1 升到 y2，到端点时淡出，循环
    u = t / T; fr = (m['f'] + m['laps'] * u) % 1.0; y = m['y1'] + (m['y2'] - m['y1']) * fr
    x = m['x'] + m['wob'] * math.sin(TAU * m['kw'] * u + m['pw'])
    a = math.sin(math.pi * fr) * (0.6 + 0.4 * math.sin(TAU * m['tw'] * u + m['pt']))
    s = m['spr']; s2 = s.copy(); s2.putalpha(s.split()[3].point(lambda v: int(v * max(a, 0)))); L.alpha_composite(s2, (int(x - s.width / 2), int(y - s.height / 2)))

def make_petals(n):
    out = []
    for _ in range(n):
        out.append(dict(x0=rng.uniform(0.35, 1.0) * W, y1=rng.uniform(-0.05, 0.3) * H, y2=rng.uniform(0.75, 1.05) * H, drift=-rng.uniform(150, 450),
                        f=rng.uniform(0, 1), wob=rng.uniform(15, 45), kw=int(rng.integers(2, 5)), pw=rng.uniform(0, TAU),
                        rot=int(rng.choice([-2, -1, 1, 2])), pr=rng.uniform(0, 360), spr=petal(int(rng.uniform(20, 32)))))
    return out

def draw_petal(L, p, t):
    u = t / T; fr = (p['f'] + u) % 1.0; y = p['y1'] + (p['y2'] - p['y1']) * fr
    x = p['x0'] + p['drift'] * fr + p['wob'] * math.sin(TAU * p['kw'] * u + p['pw'])
    a = min(1, math.sin(math.pi * fr) * 3); sq = 0.35 + 0.65 * abs(math.cos(TAU * p['kw'] * u + p['pw']))
    s = p['spr'].resize((p['spr'].width, max(2, int(p['spr'].height * sq))), Image.BILINEAR).rotate(p['pr'] + 360 * p['rot'] * u, expand=True, resample=Image.BILINEAR)
    s.putalpha(s.split()[3].point(lambda v: int(v * a))); L.alpha_composite(s, (int(x - s.width / 2), int(y - s.height / 2)))

# ---- 场景配置 ----
flies, motes, petals, rain = [], [], [], None
if S == 'window':
    flies = make_butterflies(7, box(0.5, 0.95, 0.25, 0.8), 26, 38)
    motes = make_motes(40, box(0.0, 1.0, 0, 0), ((0.55, 0.85), (0.15, 0.45)), 1.6, 3.2, (255, 225, 150))
    petals = make_petals(22)
    glow = M['window_glow']; mod = lambda u: 1 + 0.05 * glow * math.sin(TAU * 2 * u)
elif S == 'studio':
    flies = make_butterflies(4, box(0.6, 0.92, 0.12, 0.5), 22, 30)
    motes = make_motes(18, box(0.2, 0.95, 0, 0), ((0.4, 0.7), (0.05, 0.3)), 1.4, 2.4, (255, 215, 140))
    gl = M['studio_glow']; win = M['studio_win']
    def flick(u): return (math.sin(TAU * 7 * u) * 0.5 + math.sin(TAU * 13 * u + 1) * 0.3 + math.sin(TAU * 29 * u + 2) * 0.2) - (0.5 * 0 + 0.3 * math.sin(1) + 0.2 * math.sin(2)) * 0
    f0 = flick(0)
    def lightning(u):  # 每个循环一次很弱的远雷闪光，只在窗户里
        d = (u - 0.62) * 12; return 0.22 * math.exp(-d * d * 40) + 0.12 * math.exp(-((u - 0.655) * 12) ** 2 * 60)
    mod = lambda u: 1 + 0.045 * gl * (flick(u) - f0)
    # 雨丝：预先生成，每条每循环下落 n 次
    rain = [dict(x=rng.uniform(0, W), f=rng.uniform(0, 1), n=int(rng.integers(14, 22)), L=rng.uniform(16, 30), a=rng.uniform(0.35, 0.65)) for _ in range(1400)]
elif S == 'dream':
    flies = make_butterflies(14, box(0.05, 0.97, 0.08, 0.85), 28, 46)
    motes = make_motes(90, box(0.0, 1.0, 0, 0), ((0.55, 0.9), (0.1, 0.5)), 1.6, 3.4, (255, 220, 120))
    glow = M['dream_glow']; mod = lambda u: 1 + 0.07 * glow * math.sin(TAU * 2 * u)

ff = subprocess.Popen([FF, '-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{W}x{H}', '-r', str(FPS), '-i', '-',
                       '-c:v', 'libx264', '-preset', 'slow', '-crf', sys.argv[4] if len(sys.argv) > 4 else '20', '-tune', 'animation',
                       '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an', OUT], stdin=subprocess.PIPE)
import os
DUMP=[int(x) for x in os.environ.get('DUMP','').split(',') if x]
for t in (DUMP or range(NF)):
    u = t / T; m = mod(u)
    fr = base * (m[..., None] if isinstance(m, np.ndarray) else m)
    if rain is not None:
        lay = Image.new('L', (W, H)); d = ImageDraw.Draw(lay)
        for r in rain:
            y = ((r['f'] + r['n'] * u) % 1.0) * (H + 60) - 30
            d.line((r['x'], y, r['x'] - r['L'] * 0.18, y + r['L']), fill=int(255 * r['a']), width=1)
        a = np.asarray(lay).astype(np.float32) / 255 * win
        fr = fr * (1 + lightning(u) * win[..., None]) ; fr = fr * (1 - a[..., None] * 0.6) + a[..., None] * 0.6 * np.array([200, 215, 240], np.float32)
    img = Image.fromarray(np.clip(fr, 0, 255).astype(np.uint8)).convert('RGBA')
    L = Image.new('RGBA', (W, H))
    for p in petals: draw_petal(L, p, t)
    for mo in motes: draw_mote(L, mo, t)
    for b in flies: draw_butterfly(L, b, t)
    img.alpha_composite(L)
    if DUMP: img.convert('RGB').save(f'raw-{S}-{t}.png'); continue
    ff.stdin.write(img.convert('RGB').tobytes())
ff.stdin.close(); ff.wait()

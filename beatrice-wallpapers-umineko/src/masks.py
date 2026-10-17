import numpy as np
from PIL import Image, ImageFilter
def arr(s): return np.asarray(Image.open(f'base-{s}.png').convert('RGB')).astype(np.float32)
def blur(m,r): return np.asarray(Image.fromarray((np.clip(m,0,1)*255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(r))).astype(np.float32)/255
def lum(a): return a[...,0]*.299+a[...,1]*.587+a[...,2]*.114
out={}
a=arr('studio'); r,g,b=a[...,0],a[...,1],a[...,2]
win=((b>r+25)&(b>70)).astype(np.float32)          # 窗外蓝色玻璃
win=blur(blur(win,3)>0.5,2)
light=((lum(a)>225)&(r>=g)&(g>b+20)).astype(np.float32)   # 烛火、吊灯高光
glow=blur(light,35); glow=glow/glow.max()
out['studio_win']=win; out['studio_glow']=glow
a=arr('window'); r,g,b=a[...,0],a[...,1],a[...,2]
sun=(lum(a)>235).astype(np.float32); sg=blur(sun,60); out['window_glow']=sg/sg.max()
a=arr('dream'); r,g,b=a[...,0],a[...,1],a[...,2]
gold=((r>200)&(g>170)&(b<170)).astype(np.float32); gg=blur(gold,25); out['dream_glow']=gg/gg.max()
np.savez_compressed('masks.npz',**out)
for k,v in out.items(): Image.fromarray((v*255).astype(np.uint8)).resize((1152,720)).save(f'mask_{k}.jpg')
print({k:float(v.mean()) for k,v in out.items()})

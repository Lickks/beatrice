/**
 * 会话终态角落 Q 版 toast 的自包含 HTML。
 *
 * 跑在独立透明 BrowserWindow 里，拿不到 renderer bundle / 主题 token，
 * 所以色值内联，立绘用运行时读盘得到的 PNG data URI。
 */

const MAX_TEXT_LENGTH = 160;

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>'"]/g,
    (character) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        "'": '&#39;',
        '"': '&quot;',
      })[character] ?? character,
  );
}

function sanitizeText(value: string): string {
  return escapeHtml(Array.from(value.trim()).slice(0, MAX_TEXT_LENGTH).join(''));
}

function isSafeImageSrc(value: string): boolean {
  return value.startsWith('data:image/webp;base64,') || value.startsWith('data:image/png;base64,');
}

export interface SessionChibiToastHtmlInput {
  title: string;
  body: string;
  imageSrc: string;
  soundSrc?: string;
}

function isSafeSoundSrc(value: string | undefined): value is string {
  return typeof value === 'string' && value.startsWith('data:audio/mpeg;base64,');
}

export function buildSessionChibiToastHtml(input: SessionChibiToastHtmlInput): string {
  if (!isSafeImageSrc(input.imageSrc)) {
    throw new TypeError('Invalid session chibi image src');
  }
  const title = sanitizeText(input.title);
  const body = sanitizeText(input.body);
  const sound = isSafeSoundSrc(input.soundSrc)
    ? `<audio id="chime" src="${input.soundSrc}" autoplay></audio>`
    : '';
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="color-scheme" content="light dark">
<style>
html,body{margin:0;width:100%;height:100%;background:transparent;overflow:hidden;font-family:"HarmonyOS Sans SC",Inter,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
.stage{width:100%;height:100%;display:flex;align-items:flex-end;justify-content:flex-end}
.pet{appearance:none;border:0;background:transparent;padding:0;width:212px;display:flex;flex-direction:column;align-items:center;gap:8px;cursor:pointer;color:inherit;animation:in .22s ease-out both}
.pet.out{animation:out .18s ease-in both}
img{width:200px;height:200px;object-fit:contain;user-select:none;filter:drop-shadow(0 10px 18px rgba(0,0,0,.28))}
.caption{max-width:200px;padding:7px 12px;border-radius:999px;background:rgba(43,40,40,.88);color:#f4f4f2;text-align:center;box-shadow:0 8px 20px rgba(0,0,0,.18)}
.title{font-size:12px;font-weight:600;line-height:1.2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.body{margin-top:2px;font-size:11px;line-height:1.2;opacity:.78;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
@keyframes in{from{opacity:0;transform:translateY(14px) scale(.96)}to{opacity:1;transform:none}}
@keyframes out{from{opacity:1}to{opacity:0;transform:translateY(10px) scale(.98)}}
@media (prefers-color-scheme:light){
  .caption{background:rgba(251,251,251,.94);color:#252222;box-shadow:0 8px 20px rgba(0,0,0,.12)}
}
</style>
</head>
<body>
<div class="stage">
<button class="pet" id="pet" type="button">
<img src="${input.imageSrc}" alt="">
<div class="caption">
<div class="title">${title}</div>
<div class="body">${body}</div>
</div>
</button>
</div>
${sound}
<script>
document.getElementById('pet').addEventListener('click',function(){
  document.title='cindy-chibi-activate';
});
var chime=document.getElementById('chime');
if(chime){chime.play().catch(function(){});}
</script>
</body>
</html>`;
}

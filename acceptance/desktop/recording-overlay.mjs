// Run only in an authorized desktop test window. Do not record login or credentials.
export function recordingOverlay() {
  const markerId = 'acc-recording-overlay';
  if (document.getElementById(markerId)) return;
  const layer = document.createElement('div');
  layer.id = markerId;
  layer.setAttribute('aria-hidden', 'true');
  layer.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;overflow:hidden;';
  document.documentElement.append(layer);
  const listeners = new AbortController();
  const binding = { capture: true, passive: true, signal: listeners.signal };
  layer.stopRecordingOverlay = () => {
    listeners.abort();
    layer.remove();
  };

  const pointer = document.createElement('div');
  pointer.style.cssText = 'position:absolute;display:none;width:19px;height:23px;background:white;filter:drop-shadow(1px 1px 2px black);clip-path:polygon(0 0,0 95%,31% 68%,53% 100%,69% 89%,49% 60%,100% 60%);';
  layer.append(pointer);
  let lastTrail = 0;
  function ring(x, y, click) {
    const dot = document.createElement('div');
    const size = click ? 30 : 6;
    dot.style.cssText = `position:absolute;left:${x - size / 2}px;top:${y - size / 2}px;width:${size}px;height:${size}px;border-radius:50%;border:${click ? 3 : 1}px solid #ffb000;background:${click ? 'transparent' : '#ffb000'};box-shadow:0 0 2px black;box-sizing:border-box;`;
    layer.append(dot);
    const duration = click ? 380 : 220;
    dot.animate([{ opacity: 1 }, { opacity: 0 }], { duration });
    setTimeout(() => dot.remove(), duration);
  }
  addEventListener('pointermove', (event) => {
    if (event.pointerType !== 'mouse') return;
    pointer.style.display = 'block';
    pointer.style.left = `${event.clientX}px`;
    pointer.style.top = `${event.clientY}px`;
    if (event.timeStamp - lastTrail >= 35) {
      ring(event.clientX, event.clientY, false);
      lastTrail = event.timeStamp;
    }
  }, binding);
  addEventListener('pointerdown', (event) => ring(event.clientX, event.clientY, true), binding);
  document.addEventListener('pointerleave', () => { pointer.style.display = 'none'; }, binding);

  const keys = { ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓', Escape: 'Esc', Tab: 'Tab', Enter: 'Enter' };
  const keycap = document.createElement('div');
  keycap.style.cssText = 'position:absolute;display:none;bottom:24px;left:50%;transform:translateX(-50%);padding:5px 14px;border-radius:6px;background:#171717;color:white;font:600 20px sans-serif;';
  layer.append(keycap);
  let hide;
  addEventListener('keydown', (event) => {
    if (!Object.hasOwn(keys, event.key) || event.repeat || document.activeElement?.matches('input[type=password]')) return;
    keycap.textContent = keys[event.key];
    keycap.style.display = 'block';
    clearTimeout(hide);
    hide = setTimeout(() => { keycap.style.display = 'none'; }, 850);
  }, binding);
}

export function stopRecordingOverlay() {
  document.getElementById('acc-recording-overlay')?.stopRecordingOverlay?.();
}

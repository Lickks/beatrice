/**
 * 会话终态角落 Q 版：短命透明置顶窗，不进任务栏，不抢焦点。
 * 成功比心 / 失败捂嘴 / 等待回复交叠双手。点一下走与系统 toast 相同的回会话路径。
 *
 * E11a：窗口与内容按「懒创建、复用、退出才销毁」管理——
 *   - 壳窗口整个进程生命周期只 new + load 一次（壳 HTML 用首条 toast 的静态资源
 *     构建成功后即缓存）；后续 toast 不再 loadURL，改用 executeJavaScript 原地
 *     换标题/正文/立绘/音效并重放入场动画——避免整页重解析 + base64 重解码；
 *   - 展示结束（自动隐藏 / 点击跳转）只 hide，窗口留着给下一条 toast；
 *   - 只有退出路径（closeSessionChibiToast，由 notificationService 的
 *     before-quit 调用）才 destroy；
 *   - 静态音频 mp3 每类最多读盘一次，base64 data URI 缓存在模块内。
 */

import { app, BrowserWindow, screen } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

import { getChibiVisualDataUri, type ChibiVisualKind } from './assets/chibiVisualAssets';
import { createLogger } from './logger';
import { buildSessionChibiToastHtml } from './sessionChibiToastHtml';
import type { SessionEventKind } from './sessionNotificationCopy';

const log = createLogger('sessionChibiToast');

const TOAST_WIDTH = 228;
const TOAST_HEIGHT = 292;
const MARGIN = 16;
const DISPLAY_MS = 3800;
const FADE_MS = 220;
const ACTIVATE_TITLE = 'cindy-chibi-activate';

const KIND_TO_VISUAL: Record<SessionEventKind, ChibiVisualKind> = {
  done: 'success',
  error: 'failure',
  'needs-reply': 'neutral',
};

let toastWindow: BrowserWindow | null = null;
/** 壳 HTML 是否已 load 完成。完成前到达的 toast 在 load 收敛后统一应用最新内容。 */
let shellLoaded = false;
let shellLoad: Promise<void> | null = null;
/**
 * 当前在展示的 toast。每条 toast 一个递增 token：
 *   - hide/fade 定时器到点时 token 不匹配 → 只是旧 toast 的定时器，忽略；
 *   - 点击激活时 token 不匹配或未 armed → 点击属于旧一轮展示，忽略。
 * 复用窗口后旧 token 自然失效，不需要 destroy 窗口来「清场」。
 */
let activeToken = 0;
let hideTimer: ReturnType<typeof setTimeout> | null = null;
let fadeTimer: ReturnType<typeof setTimeout> | null = null;

interface ActiveToast {
  token: number;
  onActivate: () => void;
  /** load/show 完成后才允许点击激活。 */
  armed: boolean;
}
let currentToast: ActiveToast | null = null;

export function sessionEventKindToChibiVisual(kind: SessionEventKind): ChibiVisualKind {
  return KIND_TO_VISUAL[kind];
}

/** 退出路径：唯一销毁窗口的地方。 */
export function closeSessionChibiToast(): void {
  clearToastTimers();
  currentToast = null;
  const win = toastWindow;
  toastWindow = null;
  shellLoaded = false;
  shellLoad = null;
  if (win && !win.isDestroyed()) {
    win.destroy();
  }
}

function createToastWindow(): BrowserWindow {
  const win = new BrowserWindow({
    ...computeToastBounds(null),
    show: false,
    frame: false,
    transparent: true,
    thickFrame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    closable: true,
    fullscreenable: false,
    focusable: true,
    acceptFirstMouse: true,
    hasShadow: false,
    skipTaskbar: process.platform !== 'darwin',
    hiddenInMissionControl: process.platform === 'darwin',
    alwaysOnTop: true,
    backgroundColor: '#00000000',
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      plugins: false,
      navigateOnDragDrop: false,
      backgroundThrottling: false,
    },
  });
  win.setAlwaysOnTop(true, 'floating');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.setIgnoreMouseEvents(false);
  win.setMenu(null);

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('data:text/html')) event.preventDefault();
  });
  // data: URL 上改 hash 在 Chromium 经常不冒泡；标题更新和窗口获焦才是可靠点击信号。
  // 处理器只在建窗时挂一次，读 currentToast 拿当前轮的输入——复用窗口不需要重挂。
  win.webContents.on('page-title-updated', (_event, title) => {
    if (title === ACTIVATE_TITLE) activateCurrentToast();
  });
  win.on('focus', () => {
    activateCurrentToast();
  });
  win.once('closed', () => {
    if (toastWindow === win) {
      toastWindow = null;
      currentToast = null;
      shellLoaded = false;
      shellLoad = null;
      clearToastTimers();
    }
  });
  return win;
}

/** 本轮激活：回调 + 收起（hide，窗口留给下一轮）。 */
function activateCurrentToast(): void {
  const toast = currentToast;
  if (!toast || !toast.armed) return;
  try {
    toast.onActivate();
  } finally {
    if (currentToast?.token === toast.token) {
      currentToast = null;
      clearToastTimers();
      const win = toastWindow;
      if (win && !win.isDestroyed()) win.hide();
    }
  }
}

interface ToastContent {
  title: string;
  body: string;
  imageSrc: string;
  soundSrc?: string;
}

/** 壳只 load 一次：后续 toast 经这一段脚本原地换内容并重放入场动画。 */
function buildContentSwapScript(content: ToastContent): string {
  const payload = JSON.stringify({
    title: content.title,
    body: content.body,
    imageSrc: content.imageSrc,
    soundSrc: content.soundSrc ?? null,
  });
  return `(function(){
  var input = ${payload};
  var pet = document.getElementById('pet');
  if (pet) {
    pet.classList.remove('out');
    pet.style.animation = 'none';
    void pet.offsetWidth;
    pet.style.animation = '';
  }
  var img = pet ? pet.querySelector('img') : null;
  if (img && input.imageSrc) img.src = input.imageSrc;
  var titleEl = pet ? pet.querySelector('.title') : null;
  if (titleEl) titleEl.textContent = input.title;
  var bodyEl = pet ? pet.querySelector('.body') : null;
  if (bodyEl) bodyEl.textContent = input.body;
  var chime = document.getElementById('chime');
  if (chime) {
    if (input.soundSrc) {
      chime.src = input.soundSrc;
      chime.play().catch(function() {});
    } else {
      chime.removeAttribute('src');
    }
  }
})();`;
}

function applyToastContent(win: BrowserWindow, content: ToastContent): Promise<void> {
  return win.webContents.executeJavaScript(buildContentSwapScript(content)).then(() => undefined);
}

export function showSessionChibiToast(input: {
  title: string;
  body: string;
  kind: SessionEventKind;
  getWindow: () => BrowserWindow | null;
  onActivate: () => void;
}): void {
  // 上一轮仍在展示：停掉它的定时器、作废它的激活回调。窗口复用，不销毁。
  clearToastTimers();

  const visual = sessionEventKindToChibiVisual(input.kind);
  const content: ToastContent = {
    title: input.title,
    body: input.body,
    imageSrc: getChibiVisualDataUri(visual),
    soundSrc: getChibiSoundDataUri(input.kind),
  };

  const token = activeToken + 1;
  activeToken = token;
  currentToast = { token, onActivate: input.onActivate, armed: false };

  const anchor = input.getWindow();
  let win = toastWindow && !toastWindow.isDestroyed() ? toastWindow : null;
  if (!win) {
    win = createToastWindow();
    toastWindow = win;
    shellLoaded = false;
    shellLoad = null;
  } else {
    // 复用：位置随当前 anchor 的显示器重新计算（跨显示器拖动后仍贴右下角）。
    win.setBounds(computeToastBounds(anchor));
  }
  const target = win as BrowserWindow;

  if (!shellLoaded) {
    // 壳 load 用**当前这条** toast 的内容构建；等待期间又来了新 toast 时,
    // load 收敛后统一应用最新 token 的内容再亮出来。
    const html = buildSessionChibiToastHtml(content);
    shellLoad = target
      .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
      .then(() => {
        shellLoaded = true;
        shellLoad = null;
      })
      .catch((error: unknown) => {
        shellLoad = null;
        log.warn('session chibi toast failed to load', {
          errorName: error instanceof Error ? error.name : typeof error,
        });
        throw error;
      });
  }

  const present = async (): Promise<void> => {
    if (shellLoad) await shellLoad;
    // load 竞态：等待期间来了新 toast / 退出收窗 —— 别把旧内容亮出来。
    if (currentToast?.token !== token || toastWindow !== target || target.isDestroyed()) return;
    await applyToastContent(target, content);
    if (currentToast?.token !== token || toastWindow !== target || target.isDestroyed()) return;
    target.showInactive();
    const toast = currentToast;
    if (toast) toast.armed = true;
    hideTimer = setTimeout(() => {
      fadeOutThenHide(token);
    }, DISPLAY_MS);
  };

  void present().catch(() => {
    if (currentToast?.token === token && toastWindow === target) {
      currentToast = null;
      clearToastTimers();
      if (!target.isDestroyed()) target.hide();
    }
  });
}

function fadeOutThenHide(token: number): void {
  const win = toastWindow;
  if (currentToast?.token !== token || !win || win.isDestroyed()) return;
  void win.webContents
    .executeJavaScript("document.getElementById('pet')?.classList.add('out')")
    .catch(() => undefined);
  fadeTimer = setTimeout(() => {
    if (currentToast?.token !== token) return;
    currentToast = null;
    clearToastTimers();
    if (!win.isDestroyed()) win.hide();
  }, FADE_MS);
}

function clearToastTimers(): void {
  if (hideTimer !== null) {
    clearTimeout(hideTimer);
    hideTimer = null;
  }
  if (fadeTimer !== null) {
    clearTimeout(fadeTimer);
    fadeTimer = null;
  }
}

const SOUND_FILE_BY_KIND: Record<SessionEventKind, string> = {
  done: 'gem-collect.mp3',
  error: 'error-buzz.mp3',
  'needs-reply': 'secret-chime.mp3',
};

/** 每类音效最多读盘一次：base64 data URI 缓存（进程生命周期内不变）。 */
const soundDataUriCache = new Map<SessionEventKind, string | null>();

function getChibiSoundDataUri(kind: SessionEventKind): string | undefined {
  if (soundDataUriCache.has(kind)) {
    return soundDataUriCache.get(kind) ?? undefined;
  }
  const fileName = SOUND_FILE_BY_KIND[kind];
  const candidates = [
    path.join(__dirname, '../../native/agent-island/sounds', fileName),
    path.join(__dirname, '../../../native/agent-island/sounds', fileName),
    path.join(app.getAppPath(), 'native', 'agent-island', 'sounds', fileName),
    path.join(process.resourcesPath ?? '', 'tools', 'agent-island', 'sounds', fileName),
  ];
  let dataUri: string | null = null;
  for (const filePath of candidates) {
    try {
      if (!filePath || !fs.existsSync(filePath)) continue;
      const bytes = fs.readFileSync(filePath);
      if (bytes.length > 0) {
        dataUri = `data:audio/mpeg;base64,${bytes.toString('base64')}`;
        break;
      }
    } catch {
      // 试下一个候选路径
    }
  }
  soundDataUriCache.set(kind, dataUri);
  return dataUri ?? undefined;
}

function computeToastBounds(anchor: BrowserWindow | null): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  const display = anchor && !anchor.isDestroyed()
    ? screen.getDisplayMatching(anchor.getBounds())
    : screen.getPrimaryDisplay();
  const area = display.workArea;
  return {
    x: Math.round(area.x + area.width - TOAST_WIDTH - MARGIN),
    y: Math.round(area.y + area.height - TOAST_HEIGHT - MARGIN),
    width: TOAST_WIDTH,
    height: TOAST_HEIGHT,
  };
}

export const __testing = {
  /** 单测隔离：清掉进程级音频缓存与活跃轮次（不销毁 fake 窗口）。 */
  resetForTest: (): void => {
    clearToastTimers();
    currentToast = null;
    toastWindow = null;
    shellLoaded = false;
    shellLoad = null;
    soundDataUriCache.clear();
  },
};

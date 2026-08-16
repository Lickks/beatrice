/**
 * 会话终态角落 Q 版：短命透明置顶窗，不进任务栏，不抢焦点。
 * 成功比心 / 失败捂嘴 / 等待回复交叠双手。点一下走与系统 toast 相同的回会话路径。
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
let hideTimer: ReturnType<typeof setTimeout> | null = null;
let fadeTimer: ReturnType<typeof setTimeout> | null = null;

export function sessionEventKindToChibiVisual(kind: SessionEventKind): ChibiVisualKind {
  return KIND_TO_VISUAL[kind];
}

export function closeSessionChibiToast(): void {
  clearToastTimers();
  const win = toastWindow;
  toastWindow = null;
  if (win && !win.isDestroyed()) {
    win.destroy();
  }
}

export function showSessionChibiToast(input: {
  title: string;
  body: string;
  kind: SessionEventKind;
  getWindow: () => BrowserWindow | null;
  onActivate: () => void;
}): void {
  closeSessionChibiToast();

  const visual = sessionEventKindToChibiVisual(input.kind);
  const html = buildSessionChibiToastHtml({
    title: input.title,
    body: input.body,
    imageSrc: getChibiVisualDataUri(visual),
    soundSrc: getChibiSoundDataUri(input.kind),
  });
  const bounds = computeToastBounds(input.getWindow());
  const win = new BrowserWindow({
    ...bounds,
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
  toastWindow = win;
  win.setAlwaysOnTop(true, 'floating');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.setIgnoreMouseEvents(false);
  win.setMenu(null);

  let armed = false;
  const activate = () => {
    if (!armed || toastWindow !== win) return;
    input.onActivate();
    closeSessionChibiToast();
  };

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('data:text/html')) event.preventDefault();
  });
  // data: URL 上改 hash 在 Chromium 经常不冒泡；标题更新和窗口获焦才是可靠点击信号。
  win.webContents.on('page-title-updated', (_event, title) => {
    if (title === ACTIVATE_TITLE) activate();
  });
  win.on('focus', () => {
    activate();
  });
  win.once('closed', () => {
    if (toastWindow === win) {
      toastWindow = null;
      clearToastTimers();
    }
  });

  void win
    .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
    .then(() => {
      if (toastWindow !== win || win.isDestroyed()) return;
      win.showInactive();
      armed = true;
      hideTimer = setTimeout(() => {
        fadeOutThenClose(win);
      }, DISPLAY_MS);
    })
    .catch((error: unknown) => {
      log.warn('session chibi toast failed to load', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      if (toastWindow === win) closeSessionChibiToast();
    });
}

function fadeOutThenClose(win: BrowserWindow): void {
  if (toastWindow !== win || win.isDestroyed()) return;
  void win.webContents
    .executeJavaScript("document.getElementById('pet')?.classList.add('out')")
    .catch(() => undefined);
  fadeTimer = setTimeout(() => {
    if (toastWindow === win) closeSessionChibiToast();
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

function getChibiSoundDataUri(kind: SessionEventKind): string | undefined {
  const fileName = SOUND_FILE_BY_KIND[kind];
  const candidates = [
    path.join(__dirname, '../../native/agent-island/sounds', fileName),
    path.join(__dirname, '../../../native/agent-island/sounds', fileName),
    path.join(app.getAppPath(), 'native', 'agent-island', 'sounds', fileName),
    path.join(process.resourcesPath ?? '', 'tools', 'agent-island', 'sounds', fileName),
  ];
  for (const filePath of candidates) {
    try {
      if (!filePath || !fs.existsSync(filePath)) continue;
      const bytes = fs.readFileSync(filePath);
      if (bytes.length > 0) return `data:audio/mpeg;base64,${bytes.toString('base64')}`;
    } catch {
      // 试下一个候选路径
    }
  }
  return undefined;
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

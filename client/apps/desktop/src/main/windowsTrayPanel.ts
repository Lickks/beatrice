import { ipcMain, screen, type BrowserWindow, type Rectangle, type WebContents } from 'electron';
import {
  WINDOWS_TRAY_PANEL_ACTIVATE,
  WINDOWS_TRAY_PANEL_CLOSED,
  WINDOWS_TRAY_PANEL_FRAME,
  WINDOWS_TRAY_PANEL_OPEN,
  WINDOWS_TRAY_PANEL_READY,
} from '../shared/windowsTrayPanel.js';

const WIDTH = 340;
const HEIGHT = 532;
const GAP = 8;

export function trayPanelBounds(anchor: Rectangle, workArea: Rectangle): Rectangle {
  const width = Math.min(WIDTH, workArea.width);
  const height = Math.min(HEIGHT, workArea.height);
  const right = workArea.x + workArea.width;
  const bottom = workArea.y + workArea.height;
  const above = anchor.y - height - GAP;
  const below = anchor.y + anchor.height + GAP;
  return {
    width,
    height,
    x: Math.max(workArea.x, Math.min(right - width, Math.round(anchor.x + anchor.width / 2 - width / 2))),
    y: Math.max(workArea.y, Math.min(bottom - height, above >= workArea.y ? above : below)),
  };
}

export class WindowsTrayPanel {
  private pending: { sender: WebContents; anchor: Rectangle; timer: NodeJS.Timeout } | null = null;
  private child: BrowserWindow | null = null;
  private opener: WebContents | null = null;

  constructor(private readonly focusMain: () => unknown) {
    ipcMain.on(WINDOWS_TRAY_PANEL_READY, (event) => {
      if (event.sender !== this.opener || event.senderFrame !== event.sender.mainFrame) return;
      this.ready(event.sender);
    });
    ipcMain.on(WINDOWS_TRAY_PANEL_ACTIVATE, (event) => {
      if (event.senderFrame !== event.sender.mainFrame) return;
      if (event.sender !== this.opener && event.sender !== this.pending?.sender) return;
      this.close();
      this.focusMain();
    });
  }

  toggle(main: BrowserWindow | null, anchor: Rectangle): void {
    if (this.child?.isVisible() || this.pending) {
      this.close();
      return;
    }
    if (!main || main.isDestroyed() || main.webContents.isLoadingMainFrame()) {
      this.focusMain();
      return;
    }
    const sender = main.webContents;
    const timer = setTimeout(() => {
      if (this.pending?.sender !== sender) return;
      this.close();
      this.focusMain();
    }, 1800);
    this.pending = { sender, anchor, timer };
    sender.send(WINDOWS_TRAY_PANEL_OPEN);
  }

  allow(sender: WebContents, url: string, frameName: string): ReturnType<Parameters<WebContents['setWindowOpenHandler']>[0]> | undefined {
    if (frameName !== WINDOWS_TRAY_PANEL_FRAME) return undefined;
    const request = this.pending;
    if (!request || request.sender !== sender || url !== 'about:blank' || this.child) {
      return { action: 'deny' };
    }
    const workArea = screen.getDisplayMatching(request.anchor).workArea;
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        ...trayPanelBounds(request.anchor, workArea),
        show: false,
        frame: false,
        skipTaskbar: true,
        autoHideMenuBar: true,
        resizable: false,
        maximizable: false,
        minimizable: false,
        fullscreenable: false,
        alwaysOnTop: true,
      },
    };
  }

  attach(sender: WebContents, child: BrowserWindow, frameName: string): void {
    if (frameName !== WINDOWS_TRAY_PANEL_FRAME) return;
    if (this.pending?.sender !== sender || this.child) {
      child.destroy();
      return;
    }
    this.child = child;
    this.opener = sender;
    child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    child.webContents.on('will-navigate', event => event.preventDefault());
    child.webContents.on('will-attach-webview', event => event.preventDefault());
    child.webContents.setZoomFactor(1);
    child.on('blur', () => {
      if (this.child === child) this.close();
    });
    child.on('closed', () => {
      if (this.child === child) this.close();
    });
  }

  close(): void {
    if (this.pending) clearTimeout(this.pending.timer);
    this.pending = null;
    const child = this.child;
    const opener = this.opener;
    this.child = null;
    this.opener = null;
    if (child && !child.isDestroyed()) child.destroy();
    if (opener && !opener.isDestroyed()) opener.send(WINDOWS_TRAY_PANEL_CLOSED);
  }

  private ready(sender: WebContents): void {
    if (this.pending?.sender !== sender) return;
    clearTimeout(this.pending.timer);
    this.pending = null;
    this.child?.show();
  }
}

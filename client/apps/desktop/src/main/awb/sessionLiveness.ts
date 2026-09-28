/**
 * 账号被停用 / 在别处退出后，节点只拒绝**下一次**请求；用户停在主界面不动时可能很久
 * 都没有请求。这里在窗口获得焦点时、以及窗口可见期间每 5 分钟顺手碰一次节点。
 * 判定与清场都在 refreshAwbSession → expireAwbSession 里，这里只负责「碰一下」。
 */

import { app, BrowserWindow } from 'electron';

import { getAwbProductMode } from '../../shared/awbProductMode.js';
import { getActiveAppSession } from '../appSessionState.js';
import { createAwbNodeClient } from './controlPlane.js';
import { readAwbSessionCredentials } from './store.js';

export const AWB_LIVENESS_INTERVAL_MS = 5 * 60_000;
/** 来回切窗口时最多每 10 秒碰一次。 */
export const AWB_LIVENESS_MIN_GAP_MS = 10_000;

let lastCheckAt = 0;

export async function checkAwbSessionAlive(now = Date.now()): Promise<void> {
  if (now - lastCheckAt < AWB_LIVENESS_MIN_GAP_MS) return;
  if (getActiveAppSession().mode === 'signed-out' || !readAwbSessionCredentials()) return;
  lastCheckAt = now;
  try {
    await createAwbNodeClient().whoami();
  } catch {
    // 被作废已在换票路径里处理；网络错误等下次再碰。
  }
}

function anyWindowVisible(): boolean {
  return BrowserWindow.getAllWindows().some(
    (win) => !win.isDestroyed() && win.isVisible() && !win.isMinimized(),
  );
}

/** 进程级常驻，随进程退出；启动时调一次，非产品模式不开。 */
export function startAwbSessionLiveness(): void {
  if (!getAwbProductMode().enabled) return;
  app.on('browser-window-focus', () => void checkAwbSessionAlive());
  setInterval(() => {
    if (anyWindowVisible()) void checkAwbSessionAlive();
  }, AWB_LIVENESS_INTERVAL_MS).unref?.();
}

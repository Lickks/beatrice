/**
 * Main-process product bootstrap for AWB.
 * 产品核心是 Workbench：没有有效 AWB 会话就停在登录页，不再自动进未登录本地模式。
 */

import { getAwbProductMode } from '../../shared/awbProductMode.js';
import { getActiveAppSession } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { readAwbSessionCredentials } from './store.js';

const log = createLogger('awb/product-bootstrap');

let ran = false;

/**
 * Call after auth IPC handlers are registered and before UI is considered ready.
 * Idempotent. Never throws into bootstrap.
 *
 * @param enterLocalMode 进入 local 会话（signed-out 且有 session credentials 时调用）
 * @param restoreIdentity 恢复 AWB operator 身份并广播（local 会话已持久化、
 *   不走 enterLocalMode 时调用 —— 冷启动后 user 会因跳过身份恢复而变 null）
 */
export async function maybeEnterAwbLocalMode(
  enterLocalMode: () => unknown | Promise<unknown>,
  restoreIdentity?: () => unknown | Promise<unknown>,
): Promise<void> {
  if (ran) return;
  ran = true;
  const mode = getAwbProductMode();
  if (!mode.enabled) {
    log.info('AWB product local bootstrap skipped', { enabled: mode.enabled });
    return;
  }
  try {
    const session = getActiveAppSession();
    if (session.mode !== 'signed-out') {
      log.info('AWB product local bootstrap: already in session', { mode: session.mode });
      // local 会话已持久化：enterLocalMode 不会执行，AWB operator 身份需要
      // 在这里补一次恢复，否则 renderer 的 user 为 null（侧栏未登录卡片 +
      // 设置页退出按钮被 LogoutSection 隐藏）。
      if (restoreIdentity) {
        await Promise.resolve(restoreIdentity());
      }
      return;
    }
    const credentials = readAwbSessionCredentials();
    if (!credentials) {
      log.info('AWB product bootstrap: no session, stay signed-out for login');
      return;
    }
    await Promise.resolve(enterLocalMode());
    log.info('AWB product local bootstrap: restored AWB session');
  } catch (err) {
    log.warn('AWB product local bootstrap failed', {
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

export function __resetAwbProductBootstrapForTests(): void {
  ran = false;
}

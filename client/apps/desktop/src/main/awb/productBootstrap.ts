/**
 * Main-process product bootstrap for AWB.
 * 产品核心是 Workbench：没有有效 AWB 会话就停在登录页，不再自动进未登录本地模式。
 */

import { getAwbProductMode } from '../../shared/awbProductMode.js';
import { getActiveAppSession } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { readAwbProfile } from './store.js';

const log = createLogger('awb/product-bootstrap');

let ran = false;

/**
 * Call after auth IPC handlers are registered and before UI is considered ready.
 * Idempotent. Never throws into bootstrap.
 */
export async function maybeEnterAwbLocalMode(
  enterLocalMode: () => unknown | Promise<unknown>,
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
      return;
    }
    const profile = readAwbProfile();
    if (!profile) {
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

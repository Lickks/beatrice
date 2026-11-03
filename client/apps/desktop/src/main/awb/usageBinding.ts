import { claudeResumeSessionId } from '../../shared/awbProfile.js';
import { createLogger } from '../logger.js';
import { createAwbNodeClient } from './controlPlane.js';
import { readAwbSessionCredentials } from './store.js';

const log = createLogger('awb/usageBinding');
const boundEngineSessions = new Set<string>();

/** 登记引擎会话号，供节点采集用量和冷启动 resume 使用。两个引擎共用。 */
export async function bindAwbUsageSession(
  desktopSessionId: string,
  engineSessionId: unknown,
): Promise<void> {
  const esid = claudeResumeSessionId(engineSessionId);
  if (!esid) return;
  try {
    if (!readAwbSessionCredentials()) return;
    const { readAwbSessionIdBinding } = await import('./chatTransport.js');
    const awbSessionId = await readAwbSessionIdBinding(desktopSessionId);
    if (!awbSessionId) return;
    const key = `${awbSessionId}\0${esid}`;
    if (boundEngineSessions.has(key)) return;
    await createAwbNodeClient().rpc('usage_bind', {
      session_id: awbSessionId,
      engine_session_id: esid,
    });
    boundEngineSessions.add(key);
    log.info('awb usage_bind ok', { sessionId: desktopSessionId, awbSessionId, engineSessionId: esid });
  } catch (err) {
    log.warn('awb usage_bind failed', {
      sessionId: desktopSessionId,
      code: (err as { code?: unknown } | null)?.code,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

import { createHash, randomUUID } from 'node:crypto';
import { app, ipcMain } from 'electron';
import type { SoloImConnectInput, SoloImConnection, SoloImPairing, SoloImPlatform, SoloImProjectPreference, SoloImRouting, SoloImSettings } from '../../shared/soloIm.js';
import { createLogger } from '../logger.js';
import { getSessionRowSnapshot } from '../localDb/ipc/sessions.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { captureAwbAccount, createAwbPersonalControlClient } from './controlPlane.js';
import { AwbHttpError } from './httpClient.js';
import { scopedEmployeeTicket } from './nodeScope.js';

const PREFIX = '/team/v1/me/im';
const log = createLogger('solo-im');

type Offer = { id: string; session_id: string; stop: boolean };
type Media = { name: string; mime: string; index: number; size: number };
type Delivery = SoloImProjectPreference & {
  session_id: string;
  channel_type: SoloImPlatform;
  text: string;
  context: string;
  media: Media[];
  stop: boolean;
};

export type SoloImTurn = Omit<Delivery, 'media'> & {
  deliveryId: string;
  start(): Promise<void>;
  sendFile(file: { index: number; name: string; mime: string; data: string }): Promise<void>;
  attachments: (Media & { base64: string })[];
};

export type SoloImRuntimeRecord = SoloImProjectPreference & {
  id: string;
  session_id: string;
  received_at: number;
  sync_at: number;
  channel_type: SoloImPlatform;
  question: string;
  answers?: { id: string; text: string; created_at: number }[];
  text: string;
  delivery_state: 'running' | 'sent' | 'failed';
  waiting_for_approval: boolean;
  pending_question?: string | null;
  server_managed: boolean;
  events: { type: string; tool: string; call_id: string; content: string }[];
};

export class SoloImSessionBusy extends Error {}

interface TurnHandler {
  busy(sessionId: string): boolean;
  sync(records: SoloImRuntimeRecord[], assertCurrent: () => unknown): Promise<void>;
  run(input: SoloImTurn, signal: AbortSignal): Promise<string>;
}

let handler: TurnHandler | undefined;
let worker: AbortController | undefined;

export function setSoloImTurnHandler(next: TurnHandler): void {
  handler = next;
}

function clientForAccount() {
  const account = captureAwbAccount();
  const client = createAwbPersonalControlClient();
  const device = import('../authManager.js').then(({ getDeviceId }) =>
    createHash('sha256').update(getDeviceId()).update('\0').update(app.getPath('userData')).digest('hex'));
  const request = async <T>(method: string, path: string, body?: Record<string, unknown>, query = false): Promise<T> => {
    const deviceId = await device;
    account();
    const target = query ? `${path}${path.includes('?') ? '&' : '?'}device_id=${deviceId}` : path;
    const result = await client.requestJson<{ result: T }>(target, {
      method,
      ...(method === 'POST' ? { body: { ...body, device_id: deviceId } } : body ? { body } : {}),
      authenticated: true,
      timeoutMs: 45_000,
      maxResponseBytes: 30 << 20,
    });
    account();
    return result.result;
  };
  return { request, assertCurrent: account };
}

export function registerSoloImIpc(): void {
  ipcMain.handle('solo-im:settings', async event => {
    assertTrustedAppRendererEvent(event);
    if (scopedEmployeeTicket()) return { platforms: [], connections: [], projects: [] } satisfies SoloImSettings;
    const { request, assertCurrent } = clientForAccount();
    const [config, connections, projects] = await Promise.all([
      request<{ types: SoloImSettings['platforms'] }>('GET', '/team/v1/channels/config'),
      request<SoloImConnection[]>('GET', PREFIX, undefined, true),
      request<SoloImProjectPreference[]>('GET', `${PREFIX}/projects`),
    ]);
    const visibleConnections = await Promise.all(connections.map(async connection => {
      const session = connection.this_device && connection.recent_session_id
        ? await getSessionRowSnapshot(connection.recent_session_id)
        : null;
      return {
        ...connection,
        recent_session_id: session?.status === 'active' ? connection.recent_session_id : null,
      };
    }));
    assertCurrent();
    return { platforms: config.types, connections: visibleConnections, projects } satisfies SoloImSettings;
  });
  ipcMain.handle('solo-im:connect', (event, input: SoloImConnectInput) => {
    assertTrustedAppRendererEvent(event);
    return clientForAccount().request<SoloImConnection>('POST', PREFIX, { ...input });
  });
  ipcMain.handle('solo-im:pairing', async (event, id: string) => {
    assertTrustedAppRendererEvent(event);
    if (!/^tchi_[a-z0-9]+$/i.test(id)) throw new Error('机器人连接标识无效。');
    const client = clientForAccount();
    const pairing = await client.request<SoloImPairing>('POST', `${PREFIX}/${id}/pairing`);
    client.assertCurrent();
    return pairing;
  });
  ipcMain.handle('solo-im:save-project', (event, input: SoloImProjectPreference) => {
    assertTrustedAppRendererEvent(event);
    return clientForAccount().request<SoloImProjectPreference>('PUT', `${PREFIX}/projects`, { ...input });
  });
  ipcMain.handle('solo-im:configure', (event, id: string, input: SoloImRouting) => {
    assertTrustedAppRendererEvent(event);
    if (!/^tchi_[a-z0-9]+$/i.test(id)) throw new Error('机器人连接标识无效。');
    return clientForAccount().request('PATCH', `${PREFIX}/${id}`, { ...input });
  });
  ipcMain.handle('solo-im:disconnect', (event, id: string) => {
    assertTrustedAppRendererEvent(event);
    if (!/^tchi_[a-z0-9]+$/i.test(id)) throw new Error('机器人连接标识无效。');
    return clientForAccount().request('DELETE', `${PREFIX}/${id}`);
  });
}

export function stopSoloImWorker(): void {
  worker?.abort();
  worker = undefined;
}

export function startSoloImWorker(): void {
  if (worker || scopedEmployeeTicket()) return;
  let client: ReturnType<typeof clientForAccount>;
  try {
    client = clientForAccount();
  } catch {
    return;
  }
  const current = new AbortController();
  worker = current;
  const { signal } = current;
  const active = new Set<string>();
  const pendingFinish = new Map<string, {
    lane: string;
    body: { claim_id: string; text: string; success: boolean };
  }>();
  const run = async (offer: Offer, lane: string, turnHandler: TurnHandler): Promise<void> => {
    const path = `${PREFIX}/deliveries/${offer.id}`;
    const claimId = randomUUID();
    const delivery = await client.request<Delivery>('POST', `${path}/claim`, { claim_id: claimId });
    let text: string;
    let success = false;
    try {
      const attachments: SoloImTurn['attachments'] = [];
      for (const media of delivery.media) {
        signal.throwIfAborted();
        const { base64 } = await client.request<{ base64: string }>(
          'GET', `${path}/media/${media.index}?claim_id=${claimId}`, undefined, true,
        );
        attachments.push({ ...media, base64 });
      }
      signal.throwIfAborted();
      text = await turnHandler.run({
        ...delivery, deliveryId: offer.id, attachments,
        start: async () => {
          signal.throwIfAborted();
          await client.request('POST', `${path}/start`, { claim_id: claimId });
          signal.throwIfAborted();
        },
        sendFile: async file => {
          signal.throwIfAborted();
          await client.request('POST', `${path}/files`, { claim_id: claimId, ...file });
        },
      }, signal);
      success = true;
    } catch (error) {
      if (error instanceof SoloImSessionBusy && !signal.aborted) {
        await client.request('POST', `${path}/defer`, { claim_id: claimId });
        return;
      }
      log.warn('Solo IM turn failed', { deliveryId: offer.id, error: String(error) });
      text = '这条消息处理失败。请在 Beatrice 查看会话状态，再发一条消息重试。';
    }
    if (!signal.aborted) {
      pendingFinish.set(offer.id, {
        lane, body: { claim_id: claimId, text: text.slice(0, 190_000), success },
      });
    }
  };

  let afterTime = 0;
  let afterId = '';
  async function tick(): Promise<void> {
    if (signal.aborted) return;
    try {
      for (const [id, { lane, body }] of pendingFinish) {
        if (signal.aborted) return;
        try {
          const receipt = await client.request<{ sent: boolean }>('POST', `${PREFIX}/deliveries/${id}/finish`, body);
          if (!receipt.sent) log.warn('Solo IM platform did not confirm delivery', { deliveryId: id });
        } catch (error) {
          if (!(error instanceof AwbHttpError && [403, 404, 409].includes(error.status))) {
            log.warn('Solo IM finish failed', { deliveryId: id });
            continue;
          }
        }
        pendingFinish.delete(id);
        active.delete(lane);
      }
      const turnHandler = handler;
      if (!turnHandler || signal.aborted) return;
      try {
        const [records, running] = await Promise.all([
          client.request<SoloImRuntimeRecord[]>(
            'GET', `${PREFIX}/runtime?after_time=${afterTime}&after_id=${encodeURIComponent(afterId)}`, undefined, true,
          ),
          client.request<SoloImRuntimeRecord[]>('GET', `${PREFIX}/runtime?active=true`, undefined, true),
        ]);
        if (running.length) await turnHandler.sync(running, client.assertCurrent);
        if (records.length) {
          await turnHandler.sync(records, client.assertCurrent);
          const last = records[records.length - 1];
          afterTime = last.sync_at;
          afterId = last.id;
        }
      } catch (error) {
        if (!signal.aborted) log.warn('Solo IM history sync failed', { error: String(error) });
      }
      if (signal.aborted) return;
      const offers = await client.request<Offer[]>('POST', `${PREFIX}/poll`);
      for (const offer of offers) {
        if (signal.aborted) break;
        const lane = offer.stop ? offer.id : offer.session_id;
        if (active.has(lane) || (!offer.stop && turnHandler.busy(offer.session_id))) continue;
        active.add(lane);
        void run(offer, lane, turnHandler)
          .catch(error => log.warn('Solo IM claim failed', { deliveryId: offer.id, error: String(error) }))
          .finally(() => {
            if (!pendingFinish.has(offer.id)) active.delete(lane);
          });
      }
    } catch (error) {
      if (!signal.aborted) log.warn('Solo IM polling failed', { error: String(error) });
    } finally {
      if (!signal.aborted) {
        timer = setTimeout(() => void tick(), 5_000);
        timer.unref();
      }
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  void tick();
}

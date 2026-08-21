/**
 * AWB cc-mgr client — the original remote Claude path over the AWB WebSocket bridge.
 *
 * The desktop's SSH remote sessions reach the cc-mgr daemon via `nc -U` over
 * SSH (`maker-host/cc-manager-client.ts`). AWB sessions have no SSH host; they
 * reach the same daemon through the AWB Server `/cc-mgr` WebSocket bridge
 * (Phase 1). Everything above the transport is byte-identical: `RpcClient`
 * over a Duplex + `createRemoteQuery`, with approval / oauth-refresh reverse
 * RPCs wired back to the desktop interactionRouter exactly like the SSH path.
 */

import { Duplex } from 'node:stream';

import { RpcClient, createRemoteQuery, METHODS, SERVER_METHODS } from '@cindy/maker-cc-manager';
import type {
  ApprovalRequestParams,
  ApprovalRequestResult,
  OAuthRefreshParams,
  OAuthRefreshResult,
  QueryStartParams,
  RemoteQuery,
  SessionListResult,
} from '@cindy/maker-cc-manager';

import { createLogger } from '../logger.js';
import { refreshAwbSession } from './controlPlane.js';
import { readAwbSessionCredentials } from './store.js';

const log = createLogger('awb/cc-bridge');

/** RPC request timeout — same as maker-host/cc-manager-client. */
const RPC_REQUEST_TIMEOUT_MS = 15_000;
/** Context breakdown is slower than send/interrupt; keep those at 15s. */
const CONTEXT_USAGE_TIMEOUT_MS = 60_000;
/** KILL timeout is wider (daemon drains the consume loop). */
const KILL_RPC_TIMEOUT_MS = 30_000;
/** WebSocket open + hello overall budget. */
const BRIDGE_READY_TIMEOUT_MS = 20_000;
/** Protocol ping so NAT / Nginx do not drop a quiet thinking turn. */
export const BRIDGE_PING_INTERVAL_MS = 25_000;
/** Close the bridge if a ping gets no pong (control frames still pass). */
export const BRIDGE_PING_TIMEOUT_MS = 10_000;

type BridgeSocket = {
  readyState: number;
  OPEN: number;
  send(data: unknown, cb?: (err?: Error) => void): void;
  close(): void;
  terminate(): void;
  ping?(data?: unknown, mask?: boolean, cb?: (err?: Error) => void): void;
  on(event: 'message', listener: (data: unknown) => void): void;
  on(event: 'close', listener: (code: number, reason: Buffer) => void): void;
  on(event: 'error', listener: (err: Error) => void): void;
  on(event: 'open', listener: () => void): void;
  on(event: 'pong', listener: () => void): void;
};

/**
 * Send WebSocket protocol pings while the bridge is open.
 * Control frames are not RPC bytes, so the unix-socket pipe is unchanged.
 */
export function attachBridgeHeartbeat(ws: BridgeSocket): () => void {
  let stopped = false;
  let awaitingPong = false;
  let pongTimer: ReturnType<typeof setTimeout> | undefined;

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(pingTimer);
    if (pongTimer !== undefined) clearTimeout(pongTimer);
  };

  const pingTimer = setInterval(() => {
    if (stopped || ws.readyState !== ws.OPEN) return;
    if (typeof ws.ping !== 'function') return;
    awaitingPong = true;
    try {
      ws.ping();
    } catch {
      log.warn('awb cc-mgr ping failed, closing bridge');
      stop();
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
      return;
    }
    if (pongTimer !== undefined) clearTimeout(pongTimer);
    pongTimer = setTimeout(() => {
      if (stopped || !awaitingPong) return;
      log.warn('awb cc-mgr ping timeout, closing bridge');
      stop();
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    }, BRIDGE_PING_TIMEOUT_MS);
    pongTimer.unref?.();
  }, BRIDGE_PING_INTERVAL_MS);
  pingTimer.unref?.();

  ws.on('pong', () => {
    awaitingPong = false;
    if (pongTimer !== undefined) clearTimeout(pongTimer);
  });
  ws.on('close', () => stop());
  return stop;
}

export class AwbCcBridgeError extends Error {
  readonly code: string;
  constructor(message: string, code = 'awb_cc_bridge_error') {
    super(message);
    this.name = 'AwbCcBridgeError';
    this.code = code;
  }
}

/** Wrap a `ws`-compatible WebSocket into a Node Duplex for RpcClient. */
export function wsToDuplex(ws: BridgeSocket): Duplex {
  const duplex = new Duplex({
    read() {
      /* push-driven */
    },
    write(chunk: Buffer, _enc, cb) {
      if (ws.readyState === ws.OPEN) {
        ws.send(chunk, (err) => cb(err ?? null));
      } else {
        cb(new Error('websocket not open'));
      }
    },
    final(cb) {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      cb();
    },
    destroy(err, cb) {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
      cb(err);
    },
  });
  ws.on('message', (data) => {
    duplex.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
  });
  ws.on('close', (code, reason) => {
    const message = code === 4410 ? reason.toString('utf8').trim() : '';
    duplex.destroy(message ? new Error(message) : undefined);
  });
  ws.on('error', (err) => duplex.destroy(err));
  return duplex;
}

/**
 * Open a WebSocket to the AWB Server `/cc-mgr` bridge (Bearer auth), then run
 * the standard cc-mgr handshake. Returns `{ ws, client, dispose }`; the caller
 * turns the connected `RpcClient` into a `RemoteQuery` via `openAwbCcQuery`.
 */
export async function openAwbCcBridge(refreshed = false): Promise<{
  ws: BridgeSocket;
  client: RpcClient;
  dispose: () => void;
}> {
  const credentials = readAwbSessionCredentials();
  if (!credentials) {
    throw new AwbCcBridgeError('AWB session not configured', 'not_configured');
  }
  const { WebSocket } = await import('ws');
  const wsUrl = credentials.nodeUrl.replace(/^http/, 'ws').replace(/\/+$/, '') + '/cc-mgr';
  const ws = new WebSocket(wsUrl, {
    headers: { Authorization: `Bearer ${credentials.nodeAccessToken}` },
  });

  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new AwbCcBridgeError(
          `cc-mgr bridge open timeout (${BRIDGE_READY_TIMEOUT_MS}ms)`,
          'bridge_timeout',
        ),
      );
    }, BRIDGE_READY_TIMEOUT_MS);
    ws.on('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.on('unexpected-response', (_request, response) => {
      clearTimeout(timer);
      reject(
        new AwbCcBridgeError(
          `cc-mgr bridge rejected (${response.statusCode})`,
          response.statusCode === 401 ? 'node_unauthorized' : 'bridge_rejected',
        ),
      );
    });
    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(new AwbCcBridgeError(`cc-mgr bridge error: ${err.message}`, 'bridge_error'));
    });
  });

  try {
    await ready;
  } catch (err) {
    try {
      ws.terminate();
    } catch {
      /* ignore */
    }
    if (err instanceof AwbCcBridgeError && err.code === 'node_unauthorized' && !refreshed) {
      await refreshAwbSession();
      return openAwbCcBridge(true);
    }
    throw err;
  }

  const duplex = wsToDuplex(ws as never);
  const stopHeartbeat = attachBridgeHeartbeat(ws as never);
  const client = new RpcClient(duplex, {
    onError: (err) => log.warn('awb cc-mgr bridge client error', { error: err.message }),
    onClose: () => log.debug('awb cc-mgr bridge closed'),
  });

  try {
    const hello = await client.hello({ timeoutMs: RPC_REQUEST_TIMEOUT_MS });
    log.info('awb cc-mgr hello ok', {
      protocolVersion: hello.protocolVersion,
      managerVersion: hello.managerVersion,
    });
  } catch (err) {
    stopHeartbeat();
    client.dispose();
    try {
      ws.terminate();
    } catch {
      /* ignore */
    }
    throw new AwbCcBridgeError(
      `cc-mgr hello failed: ${err instanceof Error ? err.message : String(err)}`,
      'hello_failed',
    );
  }

  return {
    ws: ws as never,
    client,
    dispose: () => {
      stopHeartbeat();
      client.dispose();
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    },
  };
}

/** Lifecycle handle for one AWB cc-mgr session. */
export interface AwbCcSessionHandle {
  remoteQuery: RemoteQuery;
  dispose: () => Promise<void>;
  detach: () => Promise<void>;
}

/**
 * Open (or reattach) an AWB cc-mgr session. Mirrors `openCcManagerSession`
 * from maker-host/cc-manager-client.ts, except the transport is the AWB
 * WebSocket bridge instead of SSH.
 */
export async function openAwbCcManagerSession(opts: {
  sessionId: string;
  startParams: QueryStartParams;
  /** Absolute path of the `claude` shim on the AWB Server (Docker: /usr/local/bin/claude). */
  claudeBinaryPath: string;
  onApprovalRequest?: (params: ApprovalRequestParams) => Promise<ApprovalRequestResult>;
  onOAuthRefresh?: (params: OAuthRefreshParams) => Promise<OAuthRefreshResult>;
}): Promise<AwbCcSessionHandle> {
  const { ws, client, dispose } = await openAwbCcBridge();

  const startParamsWithBinary: QueryStartParams = {
    ...opts.startParams,
    extraOptions: {
      ...(opts.startParams.extraOptions ?? {}),
      pathToClaudeCodeExecutable: opts.claudeBinaryPath,
    },
  };

  // Register reverse-RPC handlers — same shapes as the SSH path.
  client.setRequestHandler(SERVER_METHODS.APPROVAL_REQUEST, async (params) => {
    const p = params as ApprovalRequestParams;
    if (opts.onApprovalRequest) {
      try {
        return await opts.onApprovalRequest(p);
      } catch (err) {
        log.warn('awb approval request handler rejected', {
          kind: p.kind,
          error: (err as Error)?.message,
        });
        return {
          kind: p.kind,
          behavior: 'deny',
          reason: (err as Error)?.message ?? 'handler error',
        } satisfies ApprovalRequestResult;
      }
    }
    return {
      kind: p.kind,
      behavior: 'deny',
      reason: 'no approval handler registered',
    } satisfies ApprovalRequestResult;
  });

  client.setRequestHandler(SERVER_METHODS.OAUTH_REFRESH, async (params) => {
    const p = params as OAuthRefreshParams;
    if (opts.onOAuthRefresh) {
      try {
        return await opts.onOAuthRefresh(p);
      } catch (err) {
        log.warn('awb oauth refresh handler rejected', {
          sessionId: p.sessionId,
          error: (err as Error)?.message,
        });
        return { token: null } satisfies OAuthRefreshResult;
      }
    }
    return { token: null } satisfies OAuthRefreshResult;
  });

  // start-vs-attach: reuse the same registry reconciliation as the SSH path.
  const list = await client.request<SessionListResult>(
    METHODS.SESSION_LIST,
    {},
    {
      timeoutMs: RPC_REQUEST_TIMEOUT_MS,
    },
  );
  const listedSession = list.sessions.find((s) => s.sessionId === opts.sessionId);

  if (listedSession && !listedSession.alive) {
    await client
      .request(
        METHODS.SESSION_KILL,
        { sessionId: opts.sessionId },
        { timeoutMs: RPC_REQUEST_TIMEOUT_MS },
      )
      .catch(() => undefined);
    log.info('awb cc-mgr: dead session killed (fresh start)', { sessionId: opts.sessionId });
  }

  const existing = listedSession?.alive ? listedSession : undefined;
  const remoteQuery = existing
    ? await createRemoteQuery({
        client,
        sessionId: opts.sessionId,
        attach: { sinceSeq: existing.lastSeq },
        onReplayLossy: (result) => {
          log.warn('awb cc-mgr replay buffer lossy during reattach', {
            sessionId: opts.sessionId,
            currentSeq: result.currentSeq,
          });
        },
        rpcTimeoutMs: RPC_REQUEST_TIMEOUT_MS,
        contextUsageTimeoutMs: CONTEXT_USAGE_TIMEOUT_MS,
      })
    : await createRemoteQuery({
        client,
        sessionId: opts.sessionId,
        startParams: startParamsWithBinary,
        rpcTimeoutMs: RPC_REQUEST_TIMEOUT_MS,
        contextUsageTimeoutMs: CONTEXT_USAGE_TIMEOUT_MS,
      });

  if (existing) {
    log.info('awb cc-mgr: reattached to existing session', { sessionId: opts.sessionId });
  }

  return {
    remoteQuery,
    dispose: async () => {
      try {
        await remoteQuery.close();
      } catch (err) {
        log.debug('awb cc-mgr remoteQuery.close best-effort', {
          sessionId: opts.sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      dispose();
    },
    detach: async () => {
      dispose();
    },
  };
}

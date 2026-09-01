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
  IssueSubmitParams,
  IssueSubmitResult,
  McpProxyParams,
  McpProxyResult,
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
/**
 * 心跳间隔。这个 ping 是**半开连接的唯一探测手段**,别删。
 *
 * 对端主动关闭会走 close/error,桥自己就知道。真正难办的是半开:VPN 重连 /
 * NAT 重绑定之后连接实际已死,但本地收不到 FIN 也收不到 RST,只是再也没有
 * 字节过来。而 Claude 思考中的安静轮本来就可以几分钟没有输出 —— 光看"有没有
 * 数据"永远分不清"在想"和"线断了",只有定期 ping、看 pong 回不回得来能分。
 *
 * 不 ping 的后果不是"多等一会儿",是这一轮永久卡死:没有任何信号触发
 * RemoteQuery 的重连续传,迭代器一直挂着。
 *
 * 保活不是留着它的理由 —— 服务端 uvicorn 默认就在 ping(ws_ping_interval=20s),
 * NAT 表项两个方向的包都会刷新,那一侧已经够了。
 */
export const BRIDGE_PING_INTERVAL_MS = 25_000;
/**
 * Close the bridge if a ping gets no pong (control frames still pass).
 *
 * **必须小于 BRIDGE_PING_INTERVAL_MS**:下一轮 ping 会 clearTimeout 掉本轮的
 * pong 计时器,所以超时窗口一旦 ≥ 心跳间隔,计时器永远等不到触发,判死逻辑
 * 整个失效。
 *
 * 跨太平洋 VPN 链路上拥塞时 pong 晚十几秒是常态,10s 会把健康连接判死
 * (2026-09-01 生产日志:14:37 ping timeout 拆桥,9s 后 reattach 成功,
 * 说明链路根本没断)。取 20s —— 在心跳间隔以内,又给足了抖动余量。
 */
export const BRIDGE_PING_TIMEOUT_MS = 20_000;
/**
 * 连续多少轮收不到 pong 才判定链路死了。
 *
 * 单轮判死太紧:掉一次 pong 就拆桥,而拆桥的代价是整条会话没了、正在准备中的
 * 消息被取消(见 agent-input-coordinator 的 cancelled-before-dispatch)。真断线
 * 晚一轮发现无所谓 —— 请求-响应类 RPC 自己有 15s 超时兜着。
 */
export const BRIDGE_PING_MAX_MISSES = 2;
/**
 * 超时回调实际过去的挂钟时间超过这个倍数 → 判定是本进程被卡住,不是网络断了。
 *
 * Electron 主进程被同步操作堵住 ≥10s 时,pong 帧其实已经在 socket 缓冲区里,
 * 只是没人去读;主进程缓过来时 libuv 先跑 timers 再跑 poll,于是早就到期的
 * 超时回调抢在 pong 前面执行,把一条健康连接判死。用挂钟识别这种冻结,给它
 * 一轮机会去读那个 pong。
 */
export const BRIDGE_PING_STALL_FACTOR = 2;
/** After WS open, wait this long for an immediate 4401 / auth_required kick. */
export const BRIDGE_AUTH_SETTLE_MS = 100;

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
  off?(event: string, listener: (...args: unknown[]) => void): void;
};

/**
 * Send WebSocket protocol pings while the bridge is open.
 * Control frames are not RPC bytes, so the unix-socket pipe is unchanged.
 */
export function attachBridgeHeartbeat(ws: BridgeSocket): () => void {
  let stopped = false;
  let awaitingPong = false;
  let missedPongs = 0;
  let pingSentAt = 0;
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
    pingSentAt = Date.now();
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
      const elapsed = Date.now() - pingSentAt;
      if (elapsed >= BRIDGE_PING_TIMEOUT_MS * BRIDGE_PING_STALL_FACTOR) {
        // 本进程刚被卡住,pong 可能还没被读出来。不计入 miss,下一轮再看。
        log.warn('awb cc-mgr pong check ran late, treating as local stall', { elapsed });
        awaitingPong = false;
        return;
      }
      missedPongs += 1;
      if (missedPongs < BRIDGE_PING_MAX_MISSES) {
        log.warn('awb cc-mgr pong missed, waiting one more round', { missedPongs });
        awaitingPong = false;
        return;
      }
      log.warn('awb cc-mgr ping timeout, closing bridge', { missedPongs });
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
    missedPongs = 0;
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

function wsPayloadText(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim();
  if (Buffer.isBuffer(raw)) return raw.toString('utf8').trim();
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8').trim();
  return '';
}

/** Node expired tickets are accepted then kicked with this JSON + close 4401. */
export function isAwbCcMgrUnauthorizedPayload(raw: unknown): boolean {
  const text = wsPayloadText(raw);
  if (!text) return false;
  try {
    const parsed = JSON.parse(text) as { code?: unknown; error?: unknown };
    return parsed.code === 'auth_required' || parsed.error === 'unauthorized';
  } catch {
    return false;
  }
}

export type AwbCcMgrPostOpenResult =
  | { kind: 'ready' }
  | { kind: 'unauthorized' }
  | { kind: 'closed'; code: number; reason: string };

/**
 * After the WebSocket handshake, the node may still kick an expired ticket
 * with `auth_required` + close 4401. Wait briefly before writing hello.
 */
export function watchAwbCcMgrAuthKick(ws: BridgeSocket): {
  result: Promise<AwbCcMgrPostOpenResult>;
  settle: (settleMs?: number) => Promise<AwbCcMgrPostOpenResult>;
} {
  let settled = false;
  let finish!: (result: AwbCcMgrPostOpenResult) => void;
  const result = new Promise<AwbCcMgrPostOpenResult>((resolve) => {
    finish = (next) => {
      if (settled) return;
      settled = true;
      ws.off?.('message', onMessage);
      ws.off?.('close', onClose);
      resolve(next);
    };
  });
  const onMessage = (data: unknown): void => {
    if (isAwbCcMgrUnauthorizedPayload(data)) finish({ kind: 'unauthorized' });
  };
  const onClose = (code: unknown, reason?: unknown): void => {
    const numericCode = typeof code === 'number' ? code : 0;
    const text = wsPayloadText(reason);
    if (numericCode === 4401 || isAwbCcMgrUnauthorizedPayload(text)) {
      finish({ kind: 'unauthorized' });
      return;
    }
    finish({ kind: 'closed', code: numericCode, reason: text });
  };
  ws.on('message', onMessage);
  ws.on('close', onClose as (code: number, reason: Buffer) => void);
  const settle = async (settleMs = BRIDGE_AUTH_SETTLE_MS): Promise<AwbCcMgrPostOpenResult> => {
    if (settled) return result;
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, settleMs);
      timer.unref?.();
    });
    if (!settled) {
      if (ws.readyState === ws.OPEN) finish({ kind: 'ready' });
      else finish({ kind: 'closed', code: 0, reason: 'websocket not open' });
    }
    return result;
  };
  return { result, settle };
}

export function waitForAwbCcMgrPostOpen(
  ws: BridgeSocket,
  opts: { settleMs?: number } = {},
): Promise<AwbCcMgrPostOpenResult> {
  return watchAwbCcMgrAuthKick(ws).settle(opts.settleMs);
}

function closeDetail(code: number, reason: string): string {
  const text = reason.trim();
  if (code && text) return ` close ${code} ${text}`;
  if (code) return ` close ${code}`;
  if (text) return ` ${text}`;
  return '';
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
  const authKick = watchAwbCcMgrAuthKick(ws as never);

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

  const retryAfterRefresh = async (): Promise<{
    ws: BridgeSocket;
    client: RpcClient;
    dispose: () => void;
  }> => {
    try {
      ws.terminate();
    } catch {
      /* ignore */
    }
    await refreshAwbSession();
    return openAwbCcBridge(true);
  };

  try {
    await ready;
  } catch (err) {
    if (err instanceof AwbCcBridgeError && err.code === 'node_unauthorized' && !refreshed) {
      log.info('awb cc-mgr handshake unauthorized; refreshing node token');
      return retryAfterRefresh();
    }
    try {
      ws.terminate();
    } catch {
      /* ignore */
    }
    throw err;
  }

  const postOpen = await authKick.settle();
  if (postOpen.kind === 'unauthorized') {
    if (!refreshed) {
      log.info('awb cc-mgr kicked after open; refreshing node token');
      return retryAfterRefresh();
    }
    try {
      ws.terminate();
    } catch {
      /* ignore */
    }
    throw new AwbCcBridgeError('cc-mgr bridge unauthorized', 'node_unauthorized');
  }
  if (postOpen.kind === 'closed') {
    try {
      ws.terminate();
    } catch {
      /* ignore */
    }
    throw new AwbCcBridgeError(
      `cc-mgr bridge closed before hello${closeDetail(postOpen.code, postOpen.reason)}`,
      'bridge_closed',
    );
  }

  const duplex = wsToDuplex(ws as never);
  const stopHeartbeat = attachBridgeHeartbeat(ws as never);
  const client = new RpcClient(duplex, {
    onError: (err) => log.warn('awb cc-mgr bridge client error', { error: err.message }),
    onClose: () => log.debug('awb cc-mgr bridge closed'),
  });

  const helloCloseRef: { current: { code: number; reason: string } | null } = { current: null };
  const onHelloClose = (code: unknown, reason?: unknown): void => {
    helloCloseRef.current = {
      code: typeof code === 'number' ? code : 0,
      reason: wsPayloadText(reason),
    };
  };
  ws.on('close', onHelloClose as (code: number, reason: Buffer) => void);

  try {
    const hello = await client.hello({ timeoutMs: RPC_REQUEST_TIMEOUT_MS });
    log.info('awb cc-mgr hello ok', {
      protocolVersion: hello.protocolVersion,
      managerVersion: hello.managerVersion,
    });
  } catch (err) {
    stopHeartbeat();
    client.dispose();
    const unauthorized =
      helloCloseRef.current?.code === 4401 ||
      isAwbCcMgrUnauthorizedPayload(helloCloseRef.current?.reason) ||
      /auth_required|unauthorized/i.test(err instanceof Error ? err.message : String(err));
    if (unauthorized && !refreshed) {
      log.info('awb cc-mgr hello unauthorized; refreshing node token');
      return retryAfterRefresh();
    }
    try {
      ws.terminate();
    } catch {
      /* ignore */
    }
    const helloClose = helloCloseRef.current;
    const detail = helloClose ? closeDetail(helloClose.code, helloClose.reason) : '';
    throw new AwbCcBridgeError(
      `cc-mgr hello failed: ${err instanceof Error ? err.message : String(err)}${detail}`,
      unauthorized ? 'node_unauthorized' : 'hello_failed',
    );
  } finally {
    ws.off?.('close', onHelloClose);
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
  /**
   * 节点上的 beatrice_issue 调了 submit_feedback。桌面在这里弹确认卡并提交 ——
   * /issue 的确认卡、脱敏、客户端版本/OS/界面语言只存在于桌面, 节点执行不了。
   */
  onIssueSubmit?: (params: IssueSubmitParams) => Promise<IssueSubmitResult>;
  /**
   * 节点上的 beatrice_browser bundle 收到 tools/list 或 tools/call。桌面在这里用
   * 进程内的同名 MCP server 真正执行 —— 浏览器和登录态都在用户这台电脑上。
   */
  onMcpProxy?: (params: McpProxyParams) => Promise<McpProxyResult>;
}): Promise<AwbCcSessionHandle> {
  /**
   * 当前这条桥。断线重连会整条换掉(新 WebSocket + 新 RpcClient),所以后面
   * 一律走 `transport.client`,不要把它解构成常量。
   */
  let transport = await openAwbCcBridge();

  const startParamsWithBinary: QueryStartParams = {
    ...opts.startParams,
    extraOptions: {
      ...(opts.startParams.extraOptions ?? {}),
      pathToClaudeCodeExecutable: opts.claudeBinaryPath,
    },
  };

  // Register reverse-RPC handlers — same shapes as the SSH path.
  // 重连后必须整套重新注册:handler 挂在 RpcClient 实例上,换了连接就没了,
  // 漏注册的表现是审批弹不出来 / MCP 代理静默拒绝,而不是报错。
  const wireHandlers = (client: RpcClient): void => {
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

    client.setRequestHandler(SERVER_METHODS.ISSUE_SUBMIT, async (params) => {
      const p = params as IssueSubmitParams;
      if (!opts.onIssueSubmit) {
        return {
          ok: false,
          errorCode: 'HOST_NOT_READY',
          message: 'no issue submit handler registered',
        } satisfies IssueSubmitResult;
      }
      try {
        return await opts.onIssueSubmit(p);
      } catch (err) {
        const message = (err as Error)?.message ?? 'issue submit handler threw';
        log.warn('awb issue submit handler threw', { sessionId: p.sessionId, error: message });
        return { ok: false, errorCode: 'HOST_NOT_READY', message } satisfies IssueSubmitResult;
      }
    });

    client.setRequestHandler(SERVER_METHODS.MCP_PROXY, async (params) => {
      const p = params as McpProxyParams;
      if (!opts.onMcpProxy) {
        return {
          ok: false,
          errorCode: 'HOST_NOT_READY',
          message: 'no mcp proxy handler registered',
        } satisfies McpProxyResult;
      }
      try {
        return await opts.onMcpProxy(p);
      } catch (err) {
        const message = (err as Error)?.message ?? 'mcp proxy handler threw';
        log.warn('awb mcp proxy handler threw', {
          sessionId: p.sessionId,
          server: p.server,
          error: message,
        });
        return { ok: false, errorCode: 'CALL_FAILED', message } satisfies McpProxyResult;
      }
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
  };

  wireHandlers(transport.client);

  /**
   * 断线重连:重开一条桥、重挂 handler,交给 RemoteQuery 去 `sinceSeq` 续。
   * 旧桥已经死了,dispose 只是清计时器和 socket,best-effort。
   */
  const reopen = async (): Promise<RpcClient> => {
    log.warn('awb cc-mgr bridge dropped, reconnecting', { sessionId: opts.sessionId });
    try {
      transport.dispose();
    } catch {
      /* ignore */
    }
    transport = await openAwbCcBridge();
    wireHandlers(transport.client);
    log.info('awb cc-mgr bridge reconnected', { sessionId: opts.sessionId });
    return transport.client;
  };

  // start-vs-attach: reuse the same registry reconciliation as the SSH path.
  const list = await transport.client.request<SessionListResult>(
    METHODS.SESSION_LIST,
    {},
    {
      timeoutMs: RPC_REQUEST_TIMEOUT_MS,
    },
  );
  const listedSession = list.sessions.find((s) => s.sessionId === opts.sessionId);

  if (listedSession && !listedSession.alive) {
    await transport.client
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
        client: transport.client,
        sessionId: opts.sessionId,
        attach: { sinceSeq: existing.lastSeq },
        onReplayLossy: (result) => {
          log.warn('awb cc-mgr replay buffer lossy during reattach', {
            sessionId: opts.sessionId,
            currentSeq: result.currentSeq,
          });
        },
        reopen,
        rpcTimeoutMs: RPC_REQUEST_TIMEOUT_MS,
        contextUsageTimeoutMs: CONTEXT_USAGE_TIMEOUT_MS,
      })
    : await createRemoteQuery({
        client: transport.client,
        sessionId: opts.sessionId,
        startParams: startParamsWithBinary,
        onReplayLossy: (result) => {
          log.warn('awb cc-mgr replay buffer lossy during reconnect', {
            sessionId: opts.sessionId,
            currentSeq: result.currentSeq,
          });
        },
        reopen,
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
      transport.dispose();
    },
    detach: async () => {
      transport.dispose();
    },
  };
}

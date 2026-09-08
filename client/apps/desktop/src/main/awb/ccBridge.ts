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

import {
  RpcClient,
  createRemoteQuery,
  METHODS,
  SERVER_METHODS,
  BEATRICE_HELPER_SOCK_ENV,
} from '@cindy/maker-cc-manager';
import type {
  ApprovalRequestParams,
  ApprovalRequestResult,
  CallbackAttachParams,
  CallbackAttachResult,
  IssueSubmitParams,
  IssueSubmitResult,
  McpProxyParams,
  McpProxyResult,
  McpStreamParams,
  McpStreamResult,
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
 * 数据"永远分不清"在想"和"线断了",只有定期 ping 能分。
 *
 * 不 ping 的后果不是"多等一会儿",是这一轮永久卡死:没有任何信号触发
 * RemoteQuery 的重连续传,迭代器一直挂着。
 *
 * 保活不是留着它的理由 —— 服务端 uvicorn 默认就在 ping(ws_ping_interval=20s),
 * NAT 表项两个方向的包都会刷新,那一侧已经够了。
 *
 * 取值对齐上游 device-link(packages/device-link/src/client.ts startHeartbeat):
 * 它是上游唯一一条同样要面对半开 + 弱网的链路,参数直接拿来用。
 */
export const BRIDGE_PING_INTERVAL_MS = 15_000;
/**
 * 连续多少个心跳周期完全没有入站帧才判死。15s × (3+1) ≈ 60s。
 *
 * 判死晚不再等于丢东西 —— 拆桥会触发 RemoteQuery 的自动续传,从断点接回来。
 * 所以这里按"宁可晚发现"取值:误杀一条健康连接的代价(整条会话重连、在途
 * 消息被取消)比晚一分钟发现真断线大得多。
 */
export const BRIDGE_PONG_MISS_LIMIT = 3;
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
 *
 * `label` 只进日志文案。终端桥(termBridge)共用这个心跳,两条桥的判死必须能在
 * 日志里分开数 —— 混在同一句里,「聊天桥今天断了多少次」这个排查信号就废了。
 */
export function attachBridgeHeartbeat(ws: BridgeSocket, label = 'awb cc-mgr'): () => void {
  let stopped = false;
  let misses = 0;
  /** 最近一次收到**任何**入站帧的时刻,只用于判死时把静默时长写进日志。 */
  let lastInboundAt = performance.now();

  const markInbound = (): void => {
    lastInboundAt = performance.now();
    // pong 之外的入站帧同样证明链路在工作。出字期间 pong 排在业务帧后面晚到
    // 是常态 —— 数据还在哗哗地来却把连接判死,是这条桥最主要的误杀来源。
    //
    // 清零必须挂在收帧这一侧,不能在 tick 里拿"距上次收帧多久"跟心跳周期比:
    // pong 是在上一次 tick **之后**几毫秒才到的,而下一次 tick 又整整晚 15s,
    // 算出来永远是"15 秒零几毫秒",恒大于周期,计数器只涨不落,60s 必误杀。
    // 局域网 RTT 越小越稳定触发 —— 网越快死得越勤。
    misses = 0;
  };

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(pingTimer);
  };

  const die = (reason: string, detail: Record<string, unknown>): void => {
    log.warn(`${label} ${reason}, closing bridge`, detail);
    stop();
    try {
      ws.terminate();
    } catch {
      /* ignore */
    }
  };

  const pingTimer = setInterval(() => {
    if (stopped || ws.readyState !== ws.OPEN) return;
    if (typeof ws.ping !== 'function') return;
    misses += 1;
    if (misses > BRIDGE_PONG_MISS_LIMIT) {
      die('bridge idle', { misses, idleMs: Math.round(performance.now() - lastInboundAt) });
      return;
    }
    try {
      ws.ping();
    } catch {
      die('ping failed', {});
    }
  }, BRIDGE_PING_INTERVAL_MS);
  pingTimer.unref?.();

  ws.on('pong', markInbound);
  ws.on('message', markInbound);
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

/** 回连专用桥的句柄。`env` 直接写进引擎侧的 MCP server 配置。 */
export interface AwbCcCallbackBridgeHandle {
  /** 节点上回连型 bundle 的子进程 env(含 CC_MGR_SOCK + CC_MGR_SESSION_ID)。 */
  env: Record<string, string>;
  dispose: () => void;
}

/**
 * 只为「回连」开一条 cc-mgr 桥 —— 给 agent 不跑在 cc-mgr 上的会话用(当前:codex)。
 *
 * codex 的 agent 在官方 app-server 里,不经 cc-mgr;但它在节点上拉起的那些回连型
 * MCP bundle(beatrice_issue + 七个桌面能力代理)只认 `CC_MGR_SOCK`,连的仍是
 * cc-mgr 的 unix socket。所以桌面要另开一条连接,做两件事:
 *
 *   1. `callback/attach` 把 sessionId 登记到这条连接上 —— daemon 收到 bundle 的
 *      `mcpProxy/call` / `issue/submit` 时才知道该 reverse-RPC 给谁;
 *   2. 拿回 daemon 侧算好的整份回连 env,由调用方写进 codex 的 MCP 配置(Claude
 *      那边这一步由 daemon 直接注进子进程,codex 链路里没有 daemon,只能这样传)。
 *
 * 掉线会自动重连并重新 attach:掉了不重连的表现不是报错,而是这个会话的桌面能力
 * 工具从某一刻起全部返回 HOST_NOT_READY。
 */
export async function openAwbCcCallbackBridge(opts: {
  sessionId: string;
  onIssueSubmit: (params: IssueSubmitParams) => Promise<IssueSubmitResult>;
  onMcpProxy: (params: McpProxyParams) => Promise<McpProxyResult>;
  onMcpStream: (params: McpStreamParams) => Promise<McpStreamResult>;
}): Promise<AwbCcCallbackBridgeHandle> {
  let disposed = false;
  let transport = await openAwbCcBridge();

  const wireHandlers = (client: RpcClient): void => {
    client.setRequestHandler(SERVER_METHODS.ISSUE_SUBMIT, async (params) => {
      const p = params as IssueSubmitParams;
      try {
        return await opts.onIssueSubmit(p);
      } catch (err) {
        const message = (err as Error)?.message ?? 'issue submit handler threw';
        log.warn('awb callback issue submit handler threw', {
          sessionId: p.sessionId,
          error: message,
        });
        // 与 Claude 那条路同码:桌面这一端没能把这次提交办成,对模型的语义是
        // 「宿主没准备好」,不是「用户取消了」。
        return { ok: false, errorCode: 'HOST_NOT_READY', message } satisfies IssueSubmitResult;
      }
    });
    client.setRequestHandler(SERVER_METHODS.MCP_PROXY, async (params) => {
      const p = params as McpProxyParams;
      try {
        return await opts.onMcpProxy(p);
      } catch (err) {
        const message = (err as Error)?.message ?? 'mcp proxy handler threw';
        log.warn('awb callback mcp proxy handler threw', {
          sessionId: p.sessionId,
          server: p.server,
          error: message,
        });
        return { ok: false, errorCode: 'CALL_FAILED', message } satisfies McpProxyResult;
      }
    });
    client.setRequestHandler(SERVER_METHODS.MCP_STREAM, async (params) => {
      const p = params as McpStreamParams;
      try {
        return await opts.onMcpStream(p);
      } catch (err) {
        const message = (err as Error)?.message ?? 'mcp stream handler threw';
        log.warn('awb callback mcp stream handler threw', {
          sessionId: p.sessionId,
          server: p.server,
          error: message,
        });
        return { ok: false, errorCode: 'CALL_FAILED', message } satisfies McpStreamResult;
      }
    });
  };

  const attach = async (): Promise<Record<string, string>> => {
    const result = await transport.client.request<CallbackAttachResult>(
      METHODS.CALLBACK_ATTACH,
      { sessionId: opts.sessionId } satisfies CallbackAttachParams,
      { timeoutMs: RPC_REQUEST_TIMEOUT_MS },
    );
    const env = result?.env;
    if (!env || typeof env[BEATRICE_HELPER_SOCK_ENV] !== 'string') {
      throw new AwbCcBridgeError(
        'cc-mgr callback/attach returned no回连 env (daemon too old?)',
        'hello_failed',
      );
    }
    return env;
  };

  const watchForReconnect = (): void => {
    transport.ws.on('close', () => {
      if (disposed) return;
      void (async () => {
        for (let attempt = 0; attempt < 5 && !disposed; attempt += 1) {
          await new Promise((r) => setTimeout(r, Math.min(1000 * 2 ** attempt, 15_000)));
          if (disposed) return;
          try {
            transport = await openAwbCcBridge();
            wireHandlers(transport.client);
            await attach();
            watchForReconnect();
            log.info('awb cc-mgr callback bridge reconnected', { sessionId: opts.sessionId });
            return;
          } catch (err) {
            log.warn('awb cc-mgr callback bridge reconnect failed', {
              sessionId: opts.sessionId,
              attempt: attempt + 1,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        if (!disposed) {
          log.error('awb cc-mgr callback bridge gave up reconnecting — 桌面能力工具将全部不可用', {
            sessionId: opts.sessionId,
          });
        }
      })();
    });
  };

  wireHandlers(transport.client);
  const env = await attach();
  watchForReconnect();
  log.info('awb cc-mgr callback bridge attached', {
    sessionId: opts.sessionId,
    sock: env[BEATRICE_HELPER_SOCK_ENV],
  });

  return {
    env,
    dispose: () => {
      disposed = true;
      try {
        transport.dispose();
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
  /**
   * 节点上代理用户自定义本机 MCP 的壳收到 push 或 pull。桌面在这里真正 spawn
   * 用户配置的本机命令,原样搬运字节 —— 见 mcp-integrations/customMcpStream.ts。
   */
  onMcpStream?: (params: McpStreamParams) => Promise<McpStreamResult>;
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

    client.setRequestHandler(SERVER_METHODS.MCP_STREAM, async (params) => {
      const p = params as McpStreamParams;
      if (!opts.onMcpStream) {
        return {
          ok: false,
          errorCode: 'HOST_NOT_READY',
          message: 'no mcp stream handler registered',
        } satisfies McpStreamResult;
      }
      try {
        return await opts.onMcpStream(p);
      } catch (err) {
        const message = (err as Error)?.message ?? 'mcp stream handler threw';
        log.warn('awb mcp stream handler threw', {
          sessionId: p.sessionId,
          server: p.server,
          error: message,
        });
        return { ok: false, errorCode: 'CALL_FAILED', message } satisfies McpStreamResult;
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

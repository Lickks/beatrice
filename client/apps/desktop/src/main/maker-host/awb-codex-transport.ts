/**
 * AwbCodexTransport — codex app-server NDJSON transport over the AWB Server's
 * `/codex-app-server` WebSocket bridge (契约 §4, `A` 落地 `app.py` 端点)。
 *
 * 对标 codex-remote-transport.ts 的 SshDaemonTransport,但只复刻通用部分:
 *   - state 三态机 (connecting/open/closed)
 *   - pendingWrites 队列 (connecting 时排队, open 后 drain)
 *   - fireClose/fireLine/fireStderr fan-out
 *   - Transport 接口 5 个方法的胶水、幂等 close 语义
 *
 * 丢掉的 SSH 特有部分: codexCmd bash wrapper、installRoot、discoverSocketPath、
 * startDaemon、execStream、shellQuote, 以及手搓 ws Receiver/Sender + HTTP Upgrade
 * 报文——那 120 行黑魔法只因为 SSH exec 给的是裸字节流、没有现成 WS client 可用。
 * AWB 走标准 WebSocket, 直接用 `ws` 包的 WebSocket 客户端类, 握手/帧编解码全部
 * 交给库处理。
 *
 * 鉴权: 与 awb/ccBridge.ts 的 `/cc-mgr` 桥同一套 —— `Authorization: Bearer
 * <nodeAccessToken>`, 401/4401 时刷新一次 node token 重连 (`refreshAwbSession`)。
 * 只读了 ccBridge.ts 的写法, 未改动该文件。
 *
 * 协议本身 (thread/start / item/updated / ...) 由 maker-core 的 codex client 在
 * transport 之上说话, 这层只搬 NDJSON 字节, 不解析 method、不做 cwd/MCP 改写 ——
 * `getRemoteCodexTransport(remoteHostId)` 只拿得到 remoteHostId, 没有 per-session
 * 上下文, session 级别的 cwd 解析 / MCP 注入不属于这一层 (见 codex-cc.ts 的
 * `resolveAwbWorkspacePath` / `openAwbCodexSession`, 留给上游调用方在构造
 * `opts.workingDir` 时使用)。
 */

import { readAwbSessionCredentials } from '../awb/store.js';
import { refreshAwbSession } from '../awb/controlPlane.js';

import type {
  CodexAppServerCloseHandler as CloseHandler,
  CodexAppServerLineHandler as LineHandler,
  CodexAppServerStderrHandler as StderrHandler,
  CodexAppServerTransport as Transport,
  CodexAppServerCloseInfo as TransportCloseInfo,
} from '@cindy/maker-core';

/** Minimal Logger surface we need (matches maker-core's interface shape). */
interface Logger {
  debug(msg: string, ctx?: Record<string, unknown>): void;
  info(msg: string, ctx?: Record<string, unknown>): void;
  warn(msg: string, ctx?: Record<string, unknown>): void;
  error(msg: string, ctx?: Record<string, unknown>): void;
  child(scope: string): Logger;
}

/** ws-compatible socket surface — narrowed to what this transport touches. */
interface WsLike {
  send(data: string, cb?: (err?: Error) => void): void;
  terminate(): void;
  on(event: 'open', cb: () => void): void;
  on(event: 'message', cb: (data: unknown) => void): void;
  on(event: 'error', cb: (err: Error) => void): void;
  on(event: 'close', cb: (code: number, reason: Buffer) => void): void;
  on(event: 'unexpected-response', cb: (req: unknown, res: { statusCode: number }) => void): void;
}

export interface AwbCodexTransportOptions {
  logger: Logger;
  /** WS open + auth-kick settle budget, ms. Default 20s (同 ccBridge.ts 的桥就绪预算)。 */
  readyTimeoutMs?: number;
}

type State = 'connecting' | 'open' | 'closed';

const DEFAULT_READY_TIMEOUT_MS = 20_000;

/**
 * 同步返回一个 Transport (state='connecting'); WS 连接 + 鉴权在后台跑,成功后
 * 翻 state='open' 并 drain pendingWrites,失败则 fireClose。
 */
export function createAwbCodexTransport(opts: AwbCodexTransportOptions): Transport {
  const logger = opts.logger.child('awb-codex-transport');
  const readyTimeoutMs = opts.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;

  const lineHandlers = new Set<LineHandler>();
  const stderrHandlers = new Set<StderrHandler>();
  const closeHandlers = new Set<CloseHandler>();
  const pendingWrites: Array<{ line: string; resolve: () => void; reject: (e: Error) => void }> = [];

  let state: State = 'connecting';
  let ws: WsLike | null = null;

  const fireClose = (reason: string): void => {
    if (state === 'closed') return;
    state = 'closed';
    const err = new Error(`AwbCodexTransport closed: ${reason}`);
    for (const w of pendingWrites.splice(0)) w.reject(err);
    try { ws?.terminate(); } catch { /* best-effort */ }
    ws = null;
    const info: TransportCloseInfo = { reason };
    for (const cb of closeHandlers) {
      try { cb(info); } catch { /* handler must not throw */ }
    }
  };

  const fireLine = (line: string): void => {
    for (const cb of lineHandlers) cb(line);
  };

  const fireStderr = (line: string): void => {
    for (const cb of stderrHandlers) cb(line);
  };

  const sendRaw = (line: string): Promise<void> => {
    if (!ws || state !== 'open') {
      return Promise.reject(new Error(`AwbCodexTransport.writeLine: state=${state}`));
    }
    const socket = ws;
    return new Promise<void>((resolve, reject) => {
      socket.send(line, (err?: Error) => (err ? reject(err) : resolve()));
    });
  };

  /** Connect (or reconnect once after a node-token refresh on 401/4401). */
  const connect = async (refreshed = false): Promise<void> => {
    const credentials = readAwbSessionCredentials();
    if (!credentials) {
      fireClose('AWB session not configured');
      return;
    }
    const { WebSocket } = await import('ws');
    const wsUrl = `${credentials.nodeUrl.replace(/^http/, 'ws').replace(/\/+$/, '')}/codex-app-server`;
    const socket = new WebSocket(wsUrl, {
      headers: { Authorization: `Bearer ${credentials.nodeAccessToken}` },
    }) as unknown as WsLike;

    const outcome = await new Promise<'ready' | 'unauthorized' | 'closed'>((resolve) => {
      let settled = false;
      const finish = (r: 'ready' | 'unauthorized' | 'closed'): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(r);
      };
      const timer = setTimeout(() => finish('closed'), readyTimeoutMs);
      socket.on('open', () => finish('ready'));
      socket.on('unexpected-response', (_req, res) => finish(res.statusCode === 401 ? 'unauthorized' : 'closed'));
      socket.on('error', () => finish('closed'));
      socket.on('close', (code) => finish(code === 4401 ? 'unauthorized' : 'closed'));
    });

    if (outcome === 'unauthorized') {
      try { socket.terminate(); } catch { /* best-effort */ }
      if (!refreshed) {
        logger.info('awb codex transport unauthorized; refreshing node token');
        await refreshAwbSession();
        await connect(true);
        return;
      }
      fireClose('unauthorized');
      return;
    }
    if (outcome === 'closed') {
      try { socket.terminate(); } catch { /* best-effort */ }
      fireClose('websocket did not open');
      return;
    }

    ws = socket;
    state = 'open';
    socket.on('message', (data: unknown) => {
      const text = Buffer.isBuffer(data)
        ? data.toString('utf8')
        : data instanceof ArrayBuffer
          ? Buffer.from(data).toString('utf8')
          : String(data);
      // codex app-server 发的是逐帧一条 NDJSON, 防御性按换行拆一下 (与
      // codex-remote-transport.ts 的处理口径一致)。
      for (const part of text.split('\n')) {
        if (part) fireLine(part);
      }
    });
    socket.on('error', (err: Error) => {
      // WS 本身没有独立 stderr 通道; 把连接级错误当诊断行 fan-out 出去,
      // 与 SshDaemonTransport 把 proxy stderr 暴露给上层的精神一致。
      logger.warn('awb codex transport ws error', { message: err.message });
      fireStderr(`ws error: ${err.message}`);
    });
    socket.on('close', (code, reason) => {
      if (state === 'closed') return;
      const reasonText = reason?.length ? reason.toString('utf8') : '';
      fireClose(`peer closed ws (code=${code}${reasonText ? `, reason=${reasonText}` : ''})`);
    });

    const drained = pendingWrites.splice(0);
    for (const w of drained) sendRaw(w.line).then(w.resolve, w.reject);
    logger.info('awb codex transport open');
  };

  connect().catch((err) => {
    logger.error('awb codex transport connect failed', { message: (err as Error).message });
    fireClose(`connect failed: ${(err as Error).message}`);
  });

  return {
    writeLine(line: string): Promise<void> {
      if (state === 'closed') {
        return Promise.reject(new Error('AwbCodexTransport.writeLine after close'));
      }
      if (state === 'connecting') {
        return new Promise<void>((resolve, reject) => {
          pendingWrites.push({ line, resolve, reject });
        });
      }
      return sendRaw(line);
    },

    onLine(handler: LineHandler): () => void {
      lineHandlers.add(handler);
      return () => { lineHandlers.delete(handler); };
    },

    onStderr(handler: StderrHandler): () => void {
      stderrHandlers.add(handler);
      return () => { stderrHandlers.delete(handler); };
    },

    onClose(handler: CloseHandler): () => void {
      closeHandlers.add(handler);
      return () => { closeHandlers.delete(handler); };
    },

    async close(reason = 'AwbCodexTransport.close()'): Promise<void> {
      if (state === 'closed') return;
      fireClose(reason);
    },
  };
}

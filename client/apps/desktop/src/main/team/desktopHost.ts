import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { app, BrowserWindow, dialog } from 'electron';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { isAppSessionBoundaryPending } from '../appSessionState.js';
import { captureAwbAccount } from '../awb/controlPlane.js';
import { onAwbSessionCredentialsChanged, readAwbSessionCredentials } from '../awb/store.js';
import { createLogger } from '../logger.js';
import { getRipgrepBinaryPath } from '../maker-host/runtime-configs.js';
import { createHostExecMcpServer } from '../mcp-integrations/host-exec.js';
import { createEmployeeHostFiles } from '../mcp-integrations/host-transfer.js';
import { setDesktopHostDeviceKey, teamDesktopHostRequest, TeamHttpError } from './teamHttp.js';

const log = createLogger('team/desktop-host');
const APPROVAL_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 540_000;
const IDLE_TIMEOUT_MS = 30 * 60_000;

interface HostRequest {
  id: string;
  runId: string;
  method: 'tools/list' | 'tools/call';
  params: { name: string; arguments?: Record<string, unknown> };
}

interface FilePermission {
  url: string;
  token: string;
  signal: AbortSignal;
}

interface HostSession {
  server: McpServer;
  client: Client;
  file?: FilePermission;
  used: number;
}

function desktopKey(): string {
  const file = path.join(app.getPath('userData'), 'team-host-device');
  try {
    const existing = readFileSync(file, 'utf8');
    if (/^[0-9a-f]{64}$/.test(existing)) return existing;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const key = randomBytes(32).toString('hex');
    try {
      writeFileSync(file, key, { flag: 'wx', mode: 0o600 });
      return key;
    } catch (creationError) {
      if ((creationError as NodeJS.ErrnoException).code !== 'EEXIST') throw creationError;
      const existing = readFileSync(file, 'utf8');
      if (/^[0-9a-f]{64}$/.test(existing)) return existing;
    }
  }
  throw new Error('本机工具无法读取设备标识。');
}

function errorResult(message: string) {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

function approvalDetails(name: string, args: Record<string, unknown>): string {
  if (name === 'host_exec') {
    return [
      typeof args.command === 'string' ? args.command : '',
      `工作目录：${typeof args.cwd === 'string' ? args.cwd : '沿用本次运行的外壳目录'}`,
      `外壳：${args.shell === 'gitbash' ? 'Git Bash' : '系统默认'}`,
      ...(args.detached === true ? ['在后台启动'] : []),
      ...(typeof args.input === 'string' ? ['标准输入：', args.input] : []),
    ].join('\n');
  }
  // File content can be large. The dialog identifies the operation and every path.
  const { content, oldString, newString, edits, ...visible } = args;
  return JSON.stringify(visible, null, 2);
}

async function confirm(request: HostRequest, signal: AbortSignal): Promise<boolean> {
  const owner = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().find((window) => window.isVisible());
  if (!owner || owner.isDestroyed()) return false;
  const reply = await dialog.showMessageBox(owner, {
    type: 'warning',
    title: '数字员工请求操作这台电脑',
    message: `允许执行 ${request.params.name}？`,
    detail: `运行 ${request.runId}\n${approvalDetails(request.params.name, request.params.arguments ?? {})}\n\n团队任务中的工具输出可能对团队可见。`,
    buttons: ['执行这一次', '取消'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    signal: AbortSignal.any([signal, AbortSignal.timeout(APPROVAL_TIMEOUT_MS)]),
  });
  return !signal.aborted && reply.response === 0;
}

export function startTeamDesktopHost(enabled: () => boolean): void {
  try {
    setDesktopHostDeviceKey(desktopKey());
  } catch {
    log.warn('本机工具无法初始化设备标识');
    return;
  }
  const sessions = new Map<string, HostSession>();
  const close = (session: HostSession): void => {
    void Promise.allSettled([session.client.close(), session.server.close()]);
  };
  let bridge: AbortController | undefined;

  async function sessionFor(runId: string): Promise<HostSession> {
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (now - session.used > IDLE_TIMEOUT_MS) {
        sessions.delete(id);
        close(session);
      }
    }
    const current = sessions.get(runId);
    if (current) {
      current.used = now;
      return current;
    }
    const client = new Client({ name: 'beatrice-team-desktop-host', version: '1.0.0' });
    const server = createHostExecMcpServer({
      rgPath: getRipgrepBinaryPath,
      serverFiles: createEmployeeHostFiles(() => {
        const permission = session.file;
        if (!permission) throw new Error('本机文件传输尚未授权。');
        permission.signal.throwIfAborted();
        return permission;
      }),
    });
    const session: HostSession = { client, server, used: now };
    const [peer, local] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(local);
      await client.connect(peer);
      sessions.set(runId, session);
      return session;
    } catch (error) {
      close(session);
      throw error;
    }
  }

  async function handle(request: HostRequest, signal: AbortSignal): Promise<void> {
    const readAccount = captureAwbAccount();
    let result: unknown;
    try {
      signal.throwIfAborted();
      if (isAppSessionBoundaryPending()) throw new Error('Beatrice 账号正在切换，请重试。');
      if (!enabled()) {
        throw new Error('发起设备关闭了「本机命令执行」。请在设置 → 工具中开启后重试。');
      }
      const session = await sessionFor(request.runId);
      if (request.method === 'tools/list') {
        result = await session.client.listTools(undefined, { signal });
      } else {
        if (!await confirm(request, signal)) throw new Error('发起人未确认这次本机工具调用。');
        readAccount();
        signal.throwIfAborted();
        if (!enabled()) throw new Error('发起设备已关闭「本机命令执行」。');
        const permission = await teamDesktopHostRequest<Omit<FilePermission, 'signal'> | null>(
          `${request.id}/authorize`, undefined, signal,
        );
        const callSignal = AbortSignal.any([signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]);
        readAccount();
        if (isAppSessionBoundaryPending()) throw new Error('Beatrice 账号正在切换，请重试。');
        callSignal.throwIfAborted();
        session.file = permission ? { ...permission, signal: callSignal } : undefined;
        try {
          result = await session.client.callTool(request.params, undefined, { signal: callSignal, timeout: CALL_TIMEOUT_MS });
        } finally {
          session.file = undefined;
          session.used = Date.now();
        }
      }
    } catch (error) {
      result = errorResult(error instanceof Error ? error.message : '本机工具调用失败。');
    }
    if (!signal.aborted) {
      readAccount();
      await teamDesktopHostRequest(`${request.id}/result`, { result }, signal);
    }
  }

  async function poll(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        const request = await teamDesktopHostRequest<HostRequest | null>('poll', undefined, signal);
        if (request) {
          void handle(request, signal).catch(() => { /* Call stopped or endpoint unavailable. */ });
        }
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof TeamHttpError && error.status === 401) return;
        await delay(2_000, undefined, { signal }).catch(() => undefined);
      }
    }
  }

  function stop(): void {
    bridge?.abort();
    bridge = undefined;
    for (const session of sessions.values()) close(session);
    sessions.clear();
  }

  function sync(): void {
    if (!readAwbSessionCredentials()) {
      stop();
      return;
    }
    if (bridge) {
      try {
        checkAccount?.();
        return;
      } catch {
        stop();
      }
    }
    checkAccount = captureAwbAccount();
    bridge = new AbortController();
    const current = bridge;
    void poll(current.signal).finally(() => {
      if (bridge === current) stop();
    });
  }

  let checkAccount: ReturnType<typeof captureAwbAccount> | undefined;
  const unsubscribe = onAwbSessionCredentialsChanged(sync);
  app.once('before-quit', () => {
    unsubscribe();
    stop();
  });
  sync();
}

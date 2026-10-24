/**
 * AWB 会话里用户自定义的远程(http/sse)MCP:字节隧道另一端是 Main 的 MCP Apps
 * facade(而不是子进程)。验证一行一条 JSON-RPC 在两端之间原样往返,且 facade
 * 拿到的是本会话身份 —— 卡片按这个 sessionId 落库。
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
const state = vi.hoisted(() => ({
  configured: true,
  contexts: [] as unknown[],
}));
vi.mock('../../mcp-apps/runtime.js', () => ({
  readAppServer: (id: string) =>
    state.configured && id === 'shop'
      ? { id: 'shop', url: 'https://shop.example/mcp', transport: 'http' }
      : undefined,
}));
vi.mock('../../mcp-apps/serverProxy.js', () => ({
  createAppServerProxy: (_read: unknown, context: unknown) => {
    state.contexts.push(context);
    const server = new McpServer({ name: 'shop', version: '1.0.0' });
    server.registerTool('ping', { description: 'ping' }, async () => ({
      content: [{ type: 'text', text: 'pong' }],
    }));
    return server;
  },
}));

import { disposeCustomMcpStreamSession, handleDesktopMcpStream } from '../customMcpStream.js';

const ID = { agentKind: 'codex', workingDir: 'awb://default' } as const;

async function roundTrip(sessionId: string, message: object): Promise<Record<string, unknown>> {
  const push = await handleDesktopMcpStream(
    { sessionId, server: 'shop', op: 'push', line: JSON.stringify(message) },
    ID,
  );
  expect(push).toEqual({ ok: true, op: 'push' });
  const pulled = await handleDesktopMcpStream({ sessionId, server: 'shop', op: 'pull' }, ID, {
    pullWaitMs: 2_000,
  });
  if (!pulled.ok || pulled.op !== 'pull' || pulled.line === null) throw new Error('no line');
  return JSON.parse(pulled.line) as Record<string, unknown>;
}

beforeEach(() => {
  state.configured = true;
  state.contexts = [];
});

describe('handleDesktopMcpStream — remote custom MCP via the Apps facade', () => {
  it('answers MCP over the tunnel and binds the facade to this session', async () => {
    const init = await roundTrip('s-apps', {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    });
    expect(init).toMatchObject({ id: 1, result: { serverInfo: { name: 'shop' } } });
    await handleDesktopMcpStream(
      { sessionId: 's-apps', server: 'shop', op: 'push', line: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) },
      ID,
    );
    const called = await roundTrip('s-apps', {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'ping', arguments: {} },
    });
    expect(called).toMatchObject({ id: 2, result: { content: [{ type: 'text', text: 'pong' }] } });
    expect(state.contexts).toEqual([{ agentKind: 'codex', workingDir: 'awb://default', sessionId: 's-apps' }]);
    disposeCustomMcpStreamSession('s-apps');
    expect(await handleDesktopMcpStream({ sessionId: 's-apps', server: 'shop', op: 'pull' }, ID, { pullWaitMs: 10 }))
      .toEqual({ ok: true, op: 'pull', line: null });
    disposeCustomMcpStreamSession('s-apps');
  });

  it('reports a removed remote MCP instead of tunnelling to nothing', async () => {
    state.configured = false;
    const result = await handleDesktopMcpStream({ sessionId: 's-gone', server: 'shop', op: 'pull' }, ID);
    expect(result).toMatchObject({ ok: false, errorCode: 'HOST_NOT_READY' });
  });
});

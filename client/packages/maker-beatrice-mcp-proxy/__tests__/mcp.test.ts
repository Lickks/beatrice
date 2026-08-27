/**
 * mcp.test.ts —— 节点侧 MCP 壳的透传语义。
 *
 * 关键不变量:壳自己不认识任何浏览器工具。工具表来自桌面, 调用结果来自桌面;
 * 桌面不可用时 tools/list 报空表(不抛, 否则 SDK 会把整个 server 判死, 桌面
 * 稍后连上也不会重问), tools/call 报结构化 isError。
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';

import type { McpProxyResult } from '@cindy/maker-cc-manager';

const forwardMcpRequest = vi.hoisted(() =>
  vi.fn<(deps: unknown, op: string, params?: unknown) => Promise<McpProxyResult>>(),
);

vi.mock('../src/forward.js', () => ({ forwardMcpRequest }));

const { createBeatriceMcpProxyServer } = await import('../src/mcp.js');

async function connectShell(proxied = 'beatrice_browser'): Promise<Client> {
  const server = createBeatriceMcpProxyServer({
    sockPath: '/tmp/x.sock',
    sessionId: 's-1',
    server: proxied,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '1.0.0' }, { capabilities: {} });
  await client.connect(clientTransport);
  return client;
}

describe('桌面能力 MCP 的节点壳', () => {
  it('tools/list 原样回传桌面给出的工具表', async () => {
    forwardMcpRequest.mockResolvedValue({
      ok: true,
      payload: { tools: [{ name: 'list_tools', description: '探索浏览器工具', inputSchema: { type: 'object' } }] },
    });
    const client = await connectShell();

    const listed = await client.listTools();

    expect(listed.tools.map((t) => t.name)).toEqual(['list_tools']);
    expect(forwardMcpRequest).toHaveBeenCalledWith(expect.anything(), 'listTools');
  });

  it('桌面不可用时 tools/list 报空表而不是抛错', async () => {
    forwardMcpRequest.mockResolvedValue({
      ok: false,
      errorCode: 'HOST_NOT_READY',
      message: '桌面没连上',
    });
    const client = await connectShell();

    await expect(client.listTools()).resolves.toEqual({ tools: [] });
  });

  it('tools/call 把 params 原样转发,结果原样回传', async () => {
    forwardMcpRequest.mockResolvedValue({
      ok: true,
      payload: { content: [{ type: 'text', text: '{"ok":true}' }] },
    });
    const client = await connectShell();

    const result = await client.callTool({ name: 'call_tool', arguments: { name: 'browser_snapshot' } });

    expect(result.content).toEqual([{ type: 'text', text: '{"ok":true}' }]);
    expect(forwardMcpRequest).toHaveBeenCalledWith(
      expect.anything(),
      'callTool',
      expect.objectContaining({ name: 'call_tool', arguments: { name: 'browser_snapshot' } }),
    );
  });

  it('能力被关掉时把 errorCode 结构化交给模型', async () => {
    forwardMcpRequest.mockResolvedValue({
      ok: false,
      errorCode: 'CAPABILITY_DISABLED',
      message: '用户关掉了浏览器自动化',
    });
    const client = await connectShell();

    const result = await client.callTool({ name: 'call_tool', arguments: {} });

    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ text: string }>)[0]!.text;
    expect(JSON.parse(text)).toMatchObject({ ok: false, error_code: 'CAPABILITY_DISABLED' });
  });
});

describe('parseServerArg', () => {
  it('只接受协议名单内的 server 名', async () => {
    const { parseServerArg } = await import('../src/server-arg.js');
    expect(parseServerArg(['node', 'x.cjs', '--server', 'beatrice_browser'])).toBe('beatrice_browser');
    expect(parseServerArg(['node', 'x.cjs', '--server', 'beatrice_computer'])).toBe('beatrice_computer');
    expect(parseServerArg(['node', 'x.cjs', '--server', 'beatrice_memory'])).toBe('beatrice_memory');
    // 名单外的名字一律拒绝 —— daemon 那侧也不会认, 早失败好过起一个死壳。
    // beatrice_ssh 在节点上就地执行, 不透传回桌面, 是名单外的真实例子。
    expect(parseServerArg(['node', 'x.cjs', '--server', 'beatrice_ssh'])).toBeNull();
    expect(parseServerArg(['node', 'x.cjs'])).toBeNull();
  });
});

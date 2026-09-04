/**
 * codex-cc.ts 的纯逻辑部分: env 黑名单过滤、beatrice_* MCP 描述组装、
 * codex_bin 解析的就绪校验语义。`./awb-cc.js` 整体 mock 掉 —— 它自己的
 * `resolveAwbWorkspacePath` / bundle 常量已经是"直接复用同一份值"的契约,
 * 这里只验证 codex-cc.ts 拿到这些值之后怎么用,不重复验证 awb-cc.ts 内部逻辑。
 */

import { describe, expect, it, vi } from 'vitest';

const rpcMock = vi.fn();

vi.mock('../awb-cc.js', () => ({
  BEATRICE_SSH_MCP_SERVER: 'beatrice_ssh',
  BEATRICE_SSH_BUNDLE_PATH: '/opt/awb/cc-mgr/beatrice-ssh.cjs',
  BEATRICE_SSH_NODE_BIN: 'node',
  BEATRICE_HELPER_BUNDLE_PATH: '/opt/awb/cc-mgr/beatrice-helper.cjs',
  BEATRICE_HELPER_NODE_BIN: 'node',
  BEATRICE_PROXY_BUNDLE_PATH: '/opt/awb/cc-mgr/beatrice-mcp-proxy.cjs',
  BEATRICE_PROXY_NODE_BIN: 'node',
  PROXIED_DESKTOP_CAPABILITIES: ['beatrice_memory', 'beatrice_browser'],
  requireAwbClient: () => ({ rpc: rpcMock }),
  resolveAwbWorkspacePath: vi.fn(async (cwd?: string) => `/data/operators/awb/workspaces/${cwd ?? 'default'}`),
}));

vi.mock('@cindy/maker-cc-manager', () => ({
  BEATRICE_ISSUE_MCP_SERVER: 'beatrice_issue',
  BEATRICE_MEMORY_MCP_SERVER: 'beatrice_memory',
}));

const isDesktopMcpProxyEnabled = vi.fn((capability: string): boolean => Boolean(capability));
vi.mock('../../mcp-integrations/desktopMcpProxy.js', () => ({
  isDesktopMcpProxyEnabled: (capability: string) => isDesktopMcpProxyEnabled(capability),
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

describe('stripSensitiveCodexEnv', () => {
  it('过滤 OPENAI_*/CODEX_* 敏感 key, 保留其余', async () => {
    const { stripSensitiveCodexEnv } = await import('../codex-cc.js');
    const out = stripSensitiveCodexEnv({
      OPENAI_API_KEY: 'sk-leak',
      CODEX_HOME: '/home/x/.codex',
      SOME_HARMLESS_FLAG: '1',
    });
    expect(out).toEqual({ SOME_HARMLESS_FLAG: '1' });
  });
});

describe('buildAwbCodexMcpServersConfig', () => {
  it('恒注入 beatrice_ssh (无 --session, 见文件头注释) 与 beatrice_issue', async () => {
    isDesktopMcpProxyEnabled.mockReturnValue(false);
    const { buildAwbCodexMcpServersConfig } = await import('../codex-cc.js');
    const out = buildAwbCodexMcpServersConfig({ sessionId: 's1', workingDir: 'awb://default' });
    expect(out.beatrice_ssh).toEqual({ command: 'node', args: ['/opt/awb/cc-mgr/beatrice-ssh.cjs'] });
    expect(out.beatrice_issue).toEqual({ command: 'node', args: ['/opt/awb/cc-mgr/beatrice-helper.cjs'] });
  });

  it('makerMemoryEnabled=false 时跳过 beatrice_memory, 其余按开关注入', async () => {
    isDesktopMcpProxyEnabled.mockImplementation((capability: string) => capability === 'beatrice_browser');
    const { buildAwbCodexMcpServersConfig } = await import('../codex-cc.js');
    const out = buildAwbCodexMcpServersConfig({
      sessionId: 's1',
      workingDir: 'awb://default',
      makerMemoryEnabled: false,
    });
    expect(out.beatrice_memory).toBeUndefined();
    expect(out.beatrice_browser).toEqual({
      command: 'node',
      args: ['/opt/awb/cc-mgr/beatrice-mcp-proxy.cjs', '--server', 'beatrice_browser'],
    });
  });

  it('makerMemoryEnabled=true 且开关打开时注入 beatrice_memory', async () => {
    isDesktopMcpProxyEnabled.mockReturnValue(true);
    const { buildAwbCodexMcpServersConfig } = await import('../codex-cc.js');
    const out = buildAwbCodexMcpServersConfig({
      sessionId: 's1',
      workingDir: 'awb://default',
      makerMemoryEnabled: true,
    });
    expect(out.beatrice_memory).toEqual({
      command: 'node',
      args: ['/opt/awb/cc-mgr/beatrice-mcp-proxy.cjs', '--server', 'beatrice_memory'],
    });
  });
});

describe('resolveAwbCodexBin', () => {
  it('agent_capabilities 给出 codex_bin 时原样返回', async () => {
    rpcMock.mockResolvedValueOnce({ codex_bin: '/opt/awb/codex/packages/standalone/current/codex' });
    const { resolveAwbCodexBin } = await import('../codex-cc.js');
    await expect(resolveAwbCodexBin()).resolves.toBe(
      '/opt/awb/codex/packages/standalone/current/codex',
    );
    expect(rpcMock).toHaveBeenCalledWith('agent_capabilities', { agent: 'codex' });
  });

  it('RPC 失败时落回默认路径, 不抛出 (fail-loud 由调用方的就绪校验负责)', async () => {
    rpcMock.mockRejectedValueOnce(new Error('node offline'));
    const { resolveAwbCodexBin } = await import('../codex-cc.js');
    await expect(resolveAwbCodexBin()).resolves.toBe(
      '/opt/awb/codex/packages/standalone/current/codex',
    );
  });
});

describe('openAwbCodexSession', () => {
  it('汇总 realCwd / codexBin / mcpServers 三件套', async () => {
    isDesktopMcpProxyEnabled.mockReturnValue(false);
    rpcMock.mockResolvedValueOnce({ codex_bin: '/opt/awb/codex/packages/standalone/current/codex' });
    const { openAwbCodexSession } = await import('../codex-cc.js');
    const ctx = await openAwbCodexSession({ sessionId: 's1', cwd: 'awb://myws' });
    expect(ctx.realCwd).toBe('/data/operators/awb/workspaces/awb://myws');
    expect(ctx.codexBin).toBe('/opt/awb/codex/packages/standalone/current/codex');
    expect(ctx.mcpServers.beatrice_ssh).toBeDefined();
  });
});

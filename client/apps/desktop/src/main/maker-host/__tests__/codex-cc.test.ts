/**
 * codex-cc.ts = `deps.prepareRemoteCodexSession` 的桌面实现。
 *
 * 断言口径:验的是**发出去的那份 config 本身**(codex 扁平点号键的字面形状),
 * 不是"某个 mock 被拼进了字符串"—— 键名拼错、`--session` 丢了、SSH 项目提示
 * 写成 Claude 的工具名, 这些才是真正会让远端会话功能性失效的东西。
 *
 * `./awb-cc.js` 里只 mock 掉需要网络的 `requireAwbClient`, bundle 路径常量给真值:
 * 路径写错就是 MCP 起不来, 用 mock 值断言等于什么都没测。
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';

const rpcMock = vi.fn(async () => ({}));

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
}));

vi.mock('@cindy/maker-cc-manager', () => ({
  BEATRICE_ISSUE_MCP_SERVER: 'beatrice_issue',
  BEATRICE_MEMORY_MCP_SERVER: 'beatrice_memory',
}));

const isDesktopMcpProxyEnabled = vi.fn((capability: string): boolean => Boolean(capability));
vi.mock('../../mcp-integrations/desktopMcpProxy.js', () => ({
  isDesktopMcpProxyEnabled: (capability: string, ctx: { sessionId: string; workingDir: string }) =>
    isDesktopMcpProxyEnabled(capability, ctx),
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

beforeEach(() => {
  rpcMock.mockClear();
  rpcMock.mockResolvedValue({});
  isDesktopMcpProxyEnabled.mockReset();
  isDesktopMcpProxyEnabled.mockReturnValue(false);
});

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
  it('产出 codex 扁平点号键, beatrice_ssh 必须带 --session <sessionId>', async () => {
    const { buildAwbCodexMcpServersConfig } = await import('../codex-cc.js');
    const out = buildAwbCodexMcpServersConfig({ sessionId: 's1', workingDir: 'awb://default' });
    // 嵌套 { command, args } 没有消费点 —— 只有扁平键会被 ThreadStartParams.config 认。
    expect(out.beatrice_ssh).toBeUndefined();
    expect(out['mcp_servers.beatrice_ssh.command']).toBe('node');
    expect(out['mcp_servers.beatrice_ssh.args']).toEqual([
      '/opt/awb/cc-mgr/beatrice-ssh.cjs',
      '--session',
      's1',
    ]);
    expect(out['mcp_servers.beatrice_issue.command']).toBe('node');
    expect(out['mcp_servers.beatrice_issue.args']).toEqual([
      '/opt/awb/cc-mgr/beatrice-helper.cjs',
    ]);
  });

  it('--session 跟的是本次会话 id, 不是写死的常量', async () => {
    const { buildAwbCodexMcpServersConfig } = await import('../codex-cc.js');
    const a = buildAwbCodexMcpServersConfig({ sessionId: 'sess-a', workingDir: 'awb://x' });
    const b = buildAwbCodexMcpServersConfig({ sessionId: 'sess-b', workingDir: 'awb://x' });
    expect(a['mcp_servers.beatrice_ssh.args']).toEqual([
      '/opt/awb/cc-mgr/beatrice-ssh.cjs',
      '--session',
      'sess-a',
    ]);
    expect(b['mcp_servers.beatrice_ssh.args']).toEqual([
      '/opt/awb/cc-mgr/beatrice-ssh.cjs',
      '--session',
      'sess-b',
    ]);
  });

  it('makerMemoryEnabled=false 时跳过 beatrice_memory, 其余按开关注入', async () => {
    isDesktopMcpProxyEnabled.mockImplementation((capability: string) => capability === 'beatrice_browser');
    const { buildAwbCodexMcpServersConfig } = await import('../codex-cc.js');
    const out = buildAwbCodexMcpServersConfig({
      sessionId: 's1',
      workingDir: 'awb://default',
      makerMemoryEnabled: false,
    });
    expect(out['mcp_servers.beatrice_memory.command']).toBeUndefined();
    expect(out['mcp_servers.beatrice_browser.args']).toEqual([
      '/opt/awb/cc-mgr/beatrice-mcp-proxy.cjs',
      '--server',
      'beatrice_browser',
    ]);
  });

  it('makerMemoryEnabled=true 且开关打开时注入 beatrice_memory', async () => {
    isDesktopMcpProxyEnabled.mockReturnValue(true);
    const { buildAwbCodexMcpServersConfig } = await import('../codex-cc.js');
    const out = buildAwbCodexMcpServersConfig({
      sessionId: 's1',
      workingDir: 'awb://default',
      makerMemoryEnabled: true,
    });
    expect(out['mcp_servers.beatrice_memory.args']).toEqual([
      '/opt/awb/cc-mgr/beatrice-mcp-proxy.cjs',
      '--server',
      'beatrice_memory',
    ]);
  });

  it('能力开关按桌面口径工作目录判, 不是翻过的 Server 路径', async () => {
    isDesktopMcpProxyEnabled.mockReturnValue(false);
    const { buildAwbCodexMcpServersConfig } = await import('../codex-cc.js');
    buildAwbCodexMcpServersConfig({ sessionId: 's1', workingDir: 'ssh://box/srv/app' });
    expect(isDesktopMcpProxyEnabled).toHaveBeenCalledWith(
      expect.any(String),
      { sessionId: 's1', workingDir: 'ssh://box/srv/app' },
    );
  });
});

describe('resolveAwbCodexProxyActive', () => {
  it('codex_proxy_active=true 才算活着', async () => {
    rpcMock.mockResolvedValueOnce({ codex_proxy_active: true });
    const { resolveAwbCodexProxyActive } = await import('../codex-cc.js');
    await expect(resolveAwbCodexProxyActive()).resolves.toBe(true);
    expect(rpcMock).toHaveBeenCalledWith('agent_capabilities', { agent: 'codex' });
  });

  it('RPC 失败 fail-closed 为 false, 不抛出', async () => {
    rpcMock.mockRejectedValueOnce(new Error('node offline'));
    const { resolveAwbCodexProxyActive } = await import('../codex-cc.js');
    await expect(resolveAwbCodexProxyActive()).resolves.toBe(false);
  });
});

describe('openAwbCodexSession', () => {
  it('awb:// 会话: 只给 MCP config, 不追加 SSH 项目提示, 不发 ssh_target_set', async () => {
    const { openAwbCodexSession } = await import('../codex-cc.js');
    const out = await openAwbCodexSession({ sessionId: 's1', workingDir: 'awb://myws' });
    expect(out.config['mcp_servers.beatrice_ssh.args']).toEqual([
      '/opt/awb/cc-mgr/beatrice-ssh.cjs',
      '--session',
      's1',
    ]);
    expect(out.developerInstructionsAppend).toBe('');
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('ssh:// 项目: 绑定 ssh_target_set 并追加 codex 口径的项目提示', async () => {
    const { openAwbCodexSession } = await import('../codex-cc.js');
    const out = await openAwbCodexSession({ sessionId: 's2', workingDir: 'ssh://box/srv/app' });
    expect(rpcMock).toHaveBeenCalledWith('ssh_target_set', {
      session_id: 's2',
      host: 'box',
      cwd: '/srv/app',
    });
    const note = out.developerInstructionsAppend;
    expect(note).toContain('box');
    expect(note).toContain('/srv/app');
    expect(note).toContain('ssh_read');
    // codex 的工具面是 shell / apply_patch —— 照抄 Claude 的工具名会指挥模型
    // 去调一个它根本没有的工具。
    expect(note).toContain('shell');
    expect(note).toContain('apply_patch');
    expect(note).not.toMatch(/Read \/ Write \/ Edit/);
    expect(note).not.toContain('Glob');
  });

  it('ssh_target_set 失败不影响会话: 照常返回 config 与提示', async () => {
    rpcMock.mockRejectedValueOnce(new Error('rpc down'));
    const { openAwbCodexSession } = await import('../codex-cc.js');
    const out = await openAwbCodexSession({ sessionId: 's3', workingDir: 'ssh://box/srv/app' });
    expect(out.config['mcp_servers.beatrice_ssh.args']).toContain('s3');
    expect(out.developerInstructionsAppend).not.toBe('');
  });
});

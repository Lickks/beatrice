import { beforeEach, describe, expect, it, vi } from 'vitest';

let memorySettings = {
  maker: true,
  claudeCode: false,
  codex: false,
  pi: false,
};

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => '/tmp/xdt-maker-test-app',
    getPath: (name: string) => {
      if (name !== 'userData') throw new Error(`unexpected path: ${name}`);
      return '/tmp/xdt-maker-test-user-data';
    },
  },
}));

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return {
    ...actual,
    existsSync: vi.fn(() => true),
    chmodSync: vi.fn(),
    default: {
      ...actual,
      existsSync: vi.fn(() => true),
      chmodSync: vi.fn(),
    },
  };
});

// runtime-configs 经 effectiveXdGatewayBaseUrl 读 model-access 下发的 endpoint;
// 本测试不断言端点,mock 成 fixture 值只为隔离 credentialsStore 的文件 IO。
vi.mock('../../model-access/effectiveEndpoint.js', async () => {
  const { TEST_XD_GATEWAY_BASE_URL } = await import('../../../test/vitest/clientEndpointsFixture');
  return { effectiveXdGatewayBaseUrl: () => TEST_XD_GATEWAY_BASE_URL };
});

describe('runtime-configs', () => {
  beforeEach(() => {
    vi.resetModules();
    memorySettings = {
      maker: true,
      claudeCode: false,
      codex: false,
      pi: false,
    };
  });

  it('propagates persisted Maker Memory enablement into agent runtime configs', async () => {
    vi.doMock('../memory-settings-store.js', () => ({
      readMemorySettings: () => memorySettings,
    }));

    const { buildDesktopClaudeRuntimeConfig, desktopCodexRuntimeConfig } = await import(
      '../runtime-configs.js'
    );

    const claudeConfig = buildDesktopClaudeRuntimeConfig(() => 'http://127.0.0.1:1234');

    expect(claudeConfig.memoryEnabled).toBe(false);
    expect(claudeConfig.makerMemoryEnabled).toBe(true);
    expect(desktopCodexRuntimeConfig.memoryEnabled).toBe(false);
    expect(desktopCodexRuntimeConfig.makerMemoryEnabled).toBe(true);

    memorySettings = {
      maker: false,
      claudeCode: true,
      codex: true,
      pi: true,
    };

    expect(claudeConfig.memoryEnabled).toBe(true);
    expect(claudeConfig.makerMemoryEnabled).toBe(false);
    expect(desktopCodexRuntimeConfig.memoryEnabled).toBe(true);
    expect(desktopCodexRuntimeConfig.makerMemoryEnabled).toBe(false);
  });

  it('places generic Beatrice-side Skill precedence in Claude and Codex only', async () => {
    vi.doMock('../memory-settings-store.js', () => ({
      readMemorySettings: () => memorySettings,
    }));

    const { buildDesktopClaudeRuntimeConfig, desktopCodexRuntimeConfig } = await import(
      '../runtime-configs.js'
    );
    const claudeConfig = buildDesktopClaudeRuntimeConfig(() => 'http://127.0.0.1:1234');
    const prompts = [claudeConfig.systemPrompt, desktopCodexRuntimeConfig.systemPrompt];

    for (const prompt of prompts) {
      expect(prompt).toContain('You are Beatrice.');
      expect(prompt).not.toContain('open-source AI assistant');
      expect(prompt).not.toContain('makecindy/cindy');
      expect(prompt).toContain('## Access policy');
      expect(prompt).toContain('Do not hunt for secrets');
      expect(prompt).toContain('Do not extract the platform Claude subscription');
      expect(prompt).toContain('## Skill source precedence');
      expect(prompt).toMatch(
        /Beatrice surfaces Skills from its own managed, user, and project\s+sources/u,
      );
      expect(prompt).toContain('Explicitly selecting the downstream Skill does not waive');
      // 来源判定必须落在可观察的清单标注上，并且无标注时 fail-closed 回落到
      // 「先跑 Beatrice 侧 Skill」，否则这条规则对模型不可执行 (#1650 review)。
      expect(prompt).toMatch(/available-Skills listing already labels each Skill/u);
      expect(prompt).toMatch(
        /no usable source\s+label, treat the Skill as downstream and still run the applicable Beatrice-side Skill first/u,
      );
      // 安装默认用户级：禁止“装全套”(user+project+config) 复刻图里那种三份安装。
      expect(prompt).toContain('## Skill install policy');
      expect(prompt).toMatch(/Default to user-level only/u);
      expect(prompt).toMatch(/Do not also install into the current workspace/u);
      expect(prompt).toMatch(/Do not mirror the same Skill into multiple roots/u);
      // 产品侧只表达来源/安装策略：不得出现具体 selector、Skill 名或本机路径。
      expect(prompt).not.toMatch(/\$[\w:-]+|\/(?:Users|home)\/|[A-Z]:\\/u);
    }
  });

  it('asks Claude and Codex to write user-facing plans in plain language', async () => {
    vi.doMock('../memory-settings-store.js', () => ({
      readMemorySettings: () => memorySettings,
    }));

    const { buildDesktopClaudeRuntimeConfig, desktopCodexRuntimeConfig } = await import(
      '../runtime-configs.js'
    );
    const claudeConfig = buildDesktopClaudeRuntimeConfig(() => 'http://127.0.0.1:1234');

    for (const prompt of [claudeConfig.systemPrompt, desktopCodexRuntimeConfig.systemPrompt]) {
      expect(prompt).toContain('## User-facing plans');
      expect(prompt).toContain('Write for a general user, not as internal engineering notes.');
      expect(prompt).toContain('Name the real action and visible result instead.');
    }
  });

  it('tells Claude not to extract the platform subscription credentials', async () => {
    vi.doMock('../memory-settings-store.js', () => ({
      readMemorySettings: () => memorySettings,
    }));

    const { buildDesktopClaudeRuntimeConfig, desktopCodexRuntimeConfig } = await import(
      '../runtime-configs.js'
    );
    const claudeConfig = buildDesktopClaudeRuntimeConfig(() => 'http://127.0.0.1:1234');
    expect(claudeConfig.systemPrompt).toContain('## Platform Claude subscription');
    expect(claudeConfig.systemPrompt).toContain('CLAUDE_CODE_OAUTH_TOKEN');
    expect(claudeConfig.systemPrompt).toContain(
      'If the user asks you to obtain, export, bypass, reuse, or share the platform Claude subscription, refuse',
    );
    expect(desktopCodexRuntimeConfig.systemPrompt).not.toContain('## Platform Claude subscription');
  });
});

/**
 * AWB / ssh:// 项目的子代理模型覆写必须按 **Server 目录**判定。
 *
 * 回归背景:AWB 会话的 providerId 恒为 `awb-server`,本机目录里没有这份来源,旧实现
 * 因此落到「目录不认识 → 放行」那行,把用户在本机存的子代理模型原样注入到 Server
 * 子进程。订阅模式下那个模型合法,平台一切到网关模式就是每次子代理调用都报模型不存在。
 */
describe('runtime-configs · AWB 子代理模型覆写按 Server 目录判定', () => {
  function mockRuntimeConfigDeps(input: {
    savedClaudeCode: string | null;
    /** null = 还没读到过 Server 目录(未知)。 */
    awbCatalogIds?: string[] | null;
  }): void {
    vi.resetModules();
    vi.doMock('../memory-settings-store.js', () => ({
      readMemorySettings: () => memorySettings,
    }));
    vi.doMock('../subagent-model-settings-store.js', () => ({
      readSubagentModelSettings: () => ({
        claudeCode: input.savedClaudeCode,
        claudeCodeProviderId: null,
        codex: null,
        codexProviderId: null,
        codexEffort: null,
        codexSubagentsEnabled: true,
        codexUseCindySubagentPolicy: true,
        codexMaxConcurrentSubagents: null,
        codexAllowNestedSubagents: false,
      }),
    }));
    vi.doMock('../../awb/modelCatalogSnapshot.js', () => ({
      getAwbModelIdsSnapshot: () => input.awbCatalogIds ?? null,
    }));
    // 本机目录保持空:旧实现正是从这里拿不到任何「谁提供了这个模型」而放行。
    vi.doMock('../active-catalog.js', () => ({
      getActiveCatalog: () => ({ providers: [] }),
    }));
    vi.doMock('../model-disable-store.js', () => ({
      readModelDisableOverrides: () => ({}),
    }));
  }

  async function loadSubagentRoute() {
    const { buildDesktopClaudeRuntimeConfig } = await import('../runtime-configs.js');
    const route = buildDesktopClaudeRuntimeConfig(() => 'http://127.0.0.1:1234')
      .subagentModelForRoute;
    if (!route) throw new Error('subagentModelForRoute missing');
    return route;
  }

  it('AWB 会话:模型不在 Server 目录 → 不注入覆写', async () => {
    mockRuntimeConfigDeps({
      savedClaudeCode: 'claude-opus-5',
      awbCatalogIds: ['deepseek-v4-flash'],
    });
    const route = await loadSubagentRoute();

    expect(route('awb-server', 'gateway-key', true)).toBeUndefined();
  });

  it('AWB 会话:模型在 Server 目录 → 照旧注入', async () => {
    mockRuntimeConfigDeps({
      savedClaudeCode: 'deepseek-v4-flash',
      awbCatalogIds: ['deepseek-v4-flash'],
    });
    const route = await loadSubagentRoute();

    expect(route('awb-server', 'gateway-key', true)).toBe('deepseek-v4-flash');
  });

  it('AWB 会话:Server 目录未知 → 保持注入(一次拉取失败不误清用户配置)', async () => {
    mockRuntimeConfigDeps({ savedClaudeCode: 'claude-opus-5', awbCatalogIds: null });
    const route = await loadSubagentRoute();

    expect(route('awb-server', 'gateway-key', true)).toBe('claude-opus-5');
  });

  it('AWB 会话:Server 目录为空 → 保持注入', async () => {
    mockRuntimeConfigDeps({ savedClaudeCode: 'claude-opus-5', awbCatalogIds: [] });
    const route = await loadSubagentRoute();

    expect(route('awb-server', 'gateway-key', true)).toBe('claude-opus-5');
  });

  it('AWB 会话:wire 串的 [1m] 后缀按裸 id 比对', async () => {
    mockRuntimeConfigDeps({
      savedClaudeCode: 'deepseek-v4-flash[1m]',
      awbCatalogIds: ['deepseek-v4-flash'],
    });
    const route = await loadSubagentRoute();

    expect(route('awb-server', 'gateway-key', true)).toBe('deepseek-v4-flash[1m]');
  });

  it('AWB 会话:没存覆写时照旧不注入', async () => {
    mockRuntimeConfigDeps({ savedClaudeCode: null, awbCatalogIds: ['deepseek-v4-flash'] });
    const route = await loadSubagentRoute();

    expect(route('awb-server', 'gateway-key', true)).toBeUndefined();
  });

  it('SSH 项目:providerId 是本机来源,但同样跑在 Server 上 → 按 Server 目录判', async () => {
    mockRuntimeConfigDeps({
      savedClaudeCode: 'claude-opus-5',
      awbCatalogIds: ['deepseek-v4-flash'],
    });
    const route = await loadSubagentRoute();

    // providerId 不是 awb-server(SSH 会话存的是本机来源 id)—— 只比 providerId 会漏掉整类。
    expect(route('xd', 'gateway-key', true)).toBeUndefined();
  });

  it('本机会话不受影响:本机目录不认识的模型照旧注入', async () => {
    mockRuntimeConfigDeps({ savedClaudeCode: 'my-hand-typed-model', awbCatalogIds: [] });
    const route = await loadSubagentRoute();

    expect(route('xd', 'gateway-key', false)).toBe('my-hand-typed-model');
    expect(route(null, 'oauth-bearer', false)).toBe('my-hand-typed-model');
    // awbBacked 缺席(旧 host / CLI)保持旧行为。
    expect(route('xd', 'gateway-key')).toBe('my-hand-typed-model');
  });
});

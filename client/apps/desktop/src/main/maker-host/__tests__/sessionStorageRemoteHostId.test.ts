/**
 * #1 回归:`maker.createSession()` 这条入库路径(maker:create-session IPC / scheduler /
 * Feishu / Orca 都经由 DesktopSessionStorage.create())也必须规范化 remoteHostId,
 * 不能让空串 / 空白原样落库 —— 否则 renderer 按 `remoteHostId ? remote : local` 分组时
 * 把它当本地,而 maker 侧又拿着一个"看似 remote"的空值,语义分裂。
 *
 * 这里 mock 掉 db client,只断言传给 insert().values() 的 row.remoteHostId。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// vi.mock 工厂会被 hoist 到 import 之上,引用模块级 let 会报未初始化;用 vi.hoisted 兜住。
const h = vi.hoisted(() => ({
  captured: null as Record<string, unknown> | null,
  updateSet: null as Record<string, unknown> | null,
  updateReturning: [] as Array<{ id: string }>,
  whereCalled: false,
  selectRows: [] as Array<Record<string, unknown>>,
}));

vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => ({
    drizzle: {
      insert: () => ({
        values: (row: Record<string, unknown>) => {
          h.captured = row;
          return Promise.resolve();
        },
      }),
      select: () => ({
        from: () => ({
          where: () => ({ limit: async () => h.selectRows }),
        }),
      }),
      update: () => ({
        set: (patch: Record<string, unknown>) => {
          h.updateSet = patch;
          return {
            where: () => {
              h.whereCalled = true;
              return { returning: async () => h.updateReturning };
            },
          };
        },
      }),
    },
  }),
}));

import { DesktopSessionStorage } from '../session-storage';

describe('DesktopSessionStorage.create remoteHostId 规范化', () => {
  beforeEach(() => {
    h.captured = null;
  });

  const base = {
    id: 's1',
    title: 'New Maker',
    workDir: '/repo',
    model: 'gpt-5.5',
    agentKind: 'codex' as const,
  };

  it('空白 host 落 null(本地语义)', async () => {
    const storage = new DesktopSessionStorage();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await storage.create({ ...base, remoteHostId: '   ' } as any);
    expect(h.captured?.remoteHostId).toBeNull();
  });

  it('空串 host 落 null', async () => {
    const storage = new DesktopSessionStorage();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await storage.create({ ...base, remoteHostId: '' } as any);
    expect(h.captured?.remoteHostId).toBeNull();
  });

  it('有效 host trim 后保留', async () => {
    const storage = new DesktopSessionStorage();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await storage.create({ ...base, remoteHostId: ' host-a ' } as any);
    expect(h.captured?.remoteHostId).toBe('host-a');
  });

  it('未传 host 落 null', async () => {
    const storage = new DesktopSessionStorage();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await storage.create({ ...base } as any);
    expect(h.captured?.remoteHostId).toBeNull();
  });
});

describe('DesktopSessionStorage.create workspaceKind', () => {
  beforeEach(() => {
    h.captured = null;
  });

  const base = {
    id: 'dialogue-session',
    title: 'New Maker',
    workDir: '/userData/dialogues/2026-06-29/dialogue-session',
    model: 'gpt-5.4',
    agentKind: 'codex' as const,
  };

  it('保留显式 dialogue 分类,即使会话有真实 workingDir', async () => {
    const storage = new DesktopSessionStorage();
    await storage.create({ ...base, workspaceKind: 'dialogue' });
    expect(h.captured?.workspaceKind).toBe('dialogue');
    expect(h.captured?.workingDir).toBe('/userData/dialogues/2026-06-29/dialogue-session');
  });

  it('未传 workspaceKind 仍按历史默认 project 落库', async () => {
    const storage = new DesktopSessionStorage();
    await storage.create(base);
    expect(h.captured?.workspaceKind).toBe('project');
  });

  it('非法 workspaceKind 不会原样落库', async () => {
    const storage = new DesktopSessionStorage();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await storage.create({ ...base, workspaceKind: 'scratch' } as any);
    expect(h.captured?.workspaceKind).toBe('project');
  });
});

describe('DesktopSessionStorage.create Review purpose', () => {
  beforeEach(() => {
    h.captured = null;
  });

  it('persists Review source in the same insert that creates the session', async () => {
    const storage = new DesktopSessionStorage();
    await storage.create({
      id: 'review-session',
      title: 'Review',
      workDir: '/repo',
      model: 'gpt-5.5',
      agentKind: 'codex',
      reviewMode: true,
    });
    expect(h.captured?.source).toBe('review');
  });
});

describe('DesktopSessionStorage.create workingDir 规范化', () => {
  beforeEach(() => {
    h.captured = null;
  });

  it('Windows 反斜杠路径入库前归一为 storage spelling', async () => {
    const storage = new DesktopSessionStorage();
    const created = await storage.create({
      id: 'windows-path-session',
      title: 'New Maker',
      workDir: 'D:\\repo\\project\\',
      model: 'gpt-5.4',
      agentKind: 'codex',
    });
    expect(h.captured?.workingDir).toBe('D:/repo/project');
    expect(created.workDir).toBe('D:/repo/project');
  });
});

/**
 * sdk_session_id 这一列在两种引擎下装的是两样东西:
 *   - Claude: `awb:<serverSessionId>`,桌面 ↔ Server session 行的持久绑定,被
 *     live SDK uuid 覆盖会打断 compact(Server session 为空 → no_resume)。
 *   - Codex: thread id,冷启动 resume 全靠它;`awb:` 绑定优先会让它永远写不进去。
 * 两种工作目录(`awb://` 工作区与 `ssh://` 项目)各留一条 —— 按 remoteHostId 比
 * 'awb' 会把 SSH 项目整类漏掉。
 */
describe('DesktopSessionStorage.update sdkSessionId', () => {
  const row = (over: Record<string, unknown>) => ({
    id: 's1',
    title: 't',
    workingDir: 'awb://myws',
    workspaceKind: 'project',
    model: 'claude',
    effort: 'high',
    permissionMode: 'ask',
    fastMode: false,
    status: 'active',
    source: 'desktop',
    sdkSessionId: 'awb:server-sess-1',
    agentKind: 'cc',
    parentSessionId: null,
    remoteHostId: 'awb',
    createdAt: 1,
    updatedAt: 1,
    ...over,
  });

  beforeEach(() => {
    h.updateSet = null;
  });

  it('Claude + awb:// 工作区: 保留 awb: 绑定, 不写 SDK uuid', async () => {
    h.selectRows = [row({})];
    await new DesktopSessionStorage().update('s1', { sdkSessionId: 'uuid-from-sdk' });
    // 绑定保留后没有要写的字段,整条 update 不发 —— 也就不推 updatedAt。
    expect(h.updateSet).toBeNull();
  });

  it('Claude + ssh:// 项目 (remoteHostId 是真实 host id): 同样保留 awb: 绑定', async () => {
    h.selectRows = [row({ workingDir: 'ssh://box/srv/app', remoteHostId: 'box' })];
    await new DesktopSessionStorage().update('s1', { sdkSessionId: 'uuid-from-sdk' });
    // 绑定保留后没有要写的字段,整条 update 不发 —— 也就不推 updatedAt。
    expect(h.updateSet).toBeNull();
  });

  it('Codex + awb:// 工作区: threadId 必须落库, 不被 awb: 绑定挡住', async () => {
    h.selectRows = [row({ agentKind: 'codex' })];
    await new DesktopSessionStorage().update('s1', { sdkSessionId: 'thread-uuid' });
    expect(h.updateSet?.sdkSessionId).toBe('thread-uuid');
    // 回收后重连回写 threadId 不是用户活动,不能把侧栏时间推到「刚刚」。
    expect(h.updateSet).not.toHaveProperty('updatedAt');
  });

  it('Codex + ssh:// 项目: threadId 同样落库', async () => {
    h.selectRows = [row({ agentKind: 'codex', workingDir: 'ssh://box/srv/app', remoteHostId: 'box' })];
    await new DesktopSessionStorage().update('s1', { sdkSessionId: 'thread-uuid' });
    expect(h.updateSet?.sdkSessionId).toBe('thread-uuid');
  });

  it('本机 Claude 会话: 照常写入', async () => {
    h.selectRows = [row({ workingDir: '/repo', remoteHostId: null, sdkSessionId: 'old-uuid' })];
    await new DesktopSessionStorage().update('s1', { sdkSessionId: 'new-uuid' });
    expect(h.updateSet?.sdkSessionId).toBe('new-uuid');
  });

  it('重新写入一个 awb: 绑定不被挡(换绑 Server session 行)', async () => {
    h.selectRows = [row({})];
    await new DesktopSessionStorage().update('s1', { sdkSessionId: 'awb:server-sess-2' });
    expect(h.updateSet?.sdkSessionId).toBe('awb:server-sess-2');
  });
});

describe('DesktopSessionStorage.compareAndClearSdkSessionId', () => {
  beforeEach(() => {
    h.updateSet = null;
    h.updateReturning = [];
    h.whereCalled = false;
  });
  it('用单条条件 update 清空旧 id，并按 returning 报告 CAS 是否命中', async () => {
    const storage = new DesktopSessionStorage();
    h.updateReturning = [{ id: 'session-1' }];
    await expect(storage.compareAndClearSdkSessionId('session-1', 'sdk-old')).resolves.toBe(true);
    expect(h.updateSet?.sdkSessionId).toBeNull();
    expect(h.updateSet).not.toHaveProperty('updatedAt');
    expect(h.whereCalled).toBe(true);
    h.updateReturning = [];
    await expect(storage.compareAndClearSdkSessionId('session-1', 'sdk-stale')).resolves.toBe(false);
  });
});

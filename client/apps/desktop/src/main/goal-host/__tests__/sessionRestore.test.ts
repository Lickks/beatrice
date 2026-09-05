import { describe, expect, it, vi } from 'vitest';

import type { Session, SessionMeta } from '@cindy/maker-core';

vi.mock('../../awb/chatTransport.js', () => ({
  resolveAwbClaudeResumeId: vi.fn(async () => 'claude-resume-from-server'),
}));

import { restoreSessionForGoal, type RestoreGoalSessionDeps } from '../sessionRestore';

const META: SessionMeta = {
  id: 'session-1',
  agentKind: 'codex',
  workDir: '/repo',
  title: 'Session',
  model: 'gpt-5',
  createdAt: 1,
  updatedAt: 1,
  sdkSessionId: 'thread-1',
};

function fakeSession(): Session {
  return {
    id: 'session-1',
    agentKind: 'codex',
    send: vi.fn(),
    onEvent: vi.fn(),
    isTurnRunning: vi.fn().mockReturnValue(false),
    abort: vi.fn(),
  } as unknown as Session;
}

function baseDeps(overrides: Partial<RestoreGoalSessionDeps> = {}): RestoreGoalSessionDeps {
  return {
    maker: {
      getSession: vi.fn(),
      getSessionMeta: vi.fn().mockResolvedValue(META),
      createSession: vi.fn().mockResolvedValue(fakeSession()),
    },
    warn: vi.fn(),
    getSessionRow: vi.fn().mockResolvedValue({ providerId: 'provider-1' }),
    hydrateProvider: vi.fn(),
    prepareOrcaStart: vi.fn().mockResolvedValue(true),
    markOrcaHydrated: vi.fn(),
    wireSession: vi.fn(),
    ...overrides,
  };
}

describe('Goal dormant session restore', () => {
  it('prepares persisted Orca context before entering Maker singleflight', async () => {
    const order: string[] = [];
    const deps = baseDeps({
      prepareOrcaStart: vi.fn().mockImplementation(async (_sessionId, opts) => {
        order.push('prepare');
        opts.vendorOptions = { orcaRole: 'lead', orcaLeadSessionId: 'session-1' };
        opts.userPrompt = 'orca lead instructions';
        return true;
      }),
    });
    vi.mocked(deps.maker.createSession).mockImplementation(async (opts) => {
      order.push('create');
      expect(opts.vendorOptions).toMatchObject({ orcaRole: 'lead' });
      expect(opts.userPrompt).toBe('orca lead instructions');
      return fakeSession();
    });
    vi.mocked(deps.markOrcaHydrated!).mockImplementation(() => {
      order.push('mark');
    });

    await expect(restoreSessionForGoal('session-1', deps)).resolves.toMatchObject({
      id: 'session-1',
    });

    expect(order).toEqual(['prepare', 'create', 'mark']);
    expect(deps.hydrateProvider).toHaveBeenCalledWith('session-1', 'provider-1');
    expect(deps.wireSession).toHaveBeenCalledOnce();
  });

  it('preserves a persisted null provider route when restoring a Pi session', async () => {
    const deps = baseDeps({
      maker: {
        getSession: vi.fn(),
        getSessionMeta: vi.fn().mockResolvedValue({ ...META, agentKind: 'pi' }),
        createSession: vi.fn().mockResolvedValue(fakeSession()),
      },
      getSessionRow: vi.fn().mockResolvedValue({ providerId: null }),
    });

    await restoreSessionForGoal('session-1', deps);

    expect(deps.maker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ agentKind: 'pi', providerId: null }),
    );
    expect(deps.hydrateProvider).toHaveBeenCalledWith('session-1', null);
  });

  it('marks Orca hydration only after successful session creation', async () => {
    const markOrcaHydrated = vi.fn();
    const warn = vi.fn();
    const deps = baseDeps({
      maker: {
        getSession: vi.fn(),
        getSessionMeta: vi.fn().mockResolvedValue(META),
        createSession: vi.fn().mockRejectedValue(new Error('start failed')),
      },
      markOrcaHydrated,
      warn,
    });

    await expect(restoreSessionForGoal('session-1', deps)).resolves.toBeUndefined();

    expect(markOrcaHydrated).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[goal-host] ensureSession createSession failed',
      expect.objectContaining({ sessionId: 'session-1' }),
    );
  });

  it('AWB prefers live maker Session (cc-mgr) without createSession', async () => {
    const liveShell = {
      id: 'awb-1',
      agentKind: 'claude-code',
      remoteHostId: 'awb',
      workDir: 'awb://ws',
      send: vi.fn(),
      onEvent: vi.fn(),
      isTurnRunning: vi.fn().mockReturnValue(false),
      abort: vi.fn(),
    };
    const deps = baseDeps({
      maker: {
        getSession: vi.fn().mockReturnValue(liveShell),
        getSessionMeta: vi.fn().mockResolvedValue({
          ...META,
          id: 'awb-1',
          agentKind: 'claude-code',
          workDir: 'awb://ws',
          remoteHostId: 'awb',
        }),
        createSession: vi.fn(),
      },
    });

    const session = await restoreSessionForGoal('awb-1', deps);
    expect(session).toBe(liveShell);
    expect(deps.maker.createSession).not.toHaveBeenCalled();
  });

  it('AWB product sessions create maker Session via DB row', async () => {
    const created = {
      id: 'awb-product',
      agentKind: 'claude-code',
      remoteHostId: 'awb',
      send: vi.fn(),
      onEvent: vi.fn(),
    };
    const deps = baseDeps({
      maker: {
        getSession: vi.fn(),
        getSessionMeta: vi.fn().mockResolvedValue(null),
        createSession: vi.fn().mockResolvedValue(created),
      },
      getSessionRow: vi.fn().mockResolvedValue({
        providerId: 'awb-server',
        remoteHostId: 'awb',
        workingDir: 'awb://default',
      }),
    });

    const session = await restoreSessionForGoal('awb-product', deps);
    expect(session).toBe(created);
    expect(deps.maker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'awb-product',
        remoteHostId: 'awb',
        providerId: 'awb-server',
        resumeSessionId: 'claude-resume-from-server',
      }),
    );
  });

  /**
   * meta 缺失(AWB 产品会话在本进程内从未活化过)时,引擎只能从会话行的 agentKind
   * 取。之前这里硬编码 'claude-code',会把 Codex 目标错存成 claude-code —— goal
   * controller 随后按 ensured.agentKind 存 GoalState.agentKind,再据此读账号配额
   * (getAccountLimit),读错账号会让 Codex 限流的 reset/auto-resume 全部错位。
   */
  it('AWB product sessions restore with the row agentKind (codex), not a hardcoded default', async () => {
    const created = {
      id: 'awb-codex',
      agentKind: 'codex',
      remoteHostId: 'awb',
      send: vi.fn(),
      onEvent: vi.fn(),
    };
    const deps = baseDeps({
      maker: {
        getSession: vi.fn(),
        getSessionMeta: vi.fn().mockResolvedValue(null),
        createSession: vi.fn().mockResolvedValue(created),
      },
      getSessionRow: vi.fn().mockResolvedValue({
        providerId: 'awb-server',
        remoteHostId: 'awb',
        workingDir: 'awb://default',
        agentKind: 'codex',
      }),
    });

    const session = await restoreSessionForGoal('awb-codex', deps);
    expect(session).toBe(created);
    expect(deps.maker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agentKind: 'codex',
        // 没有会话行里的 model 时按引擎兜底,不能沿用 Claude 的 sonnet 默认。
        model: 'gpt-5.5',
      }),
    );
  });

  it('AWB product sessions keep a row model even when the agent is codex', async () => {
    const deps = baseDeps({
      maker: {
        getSession: vi.fn(),
        getSessionMeta: vi.fn().mockResolvedValue(null),
        createSession: vi.fn().mockResolvedValue({ id: 'awb-codex-2', agentKind: 'codex' }),
      },
      getSessionRow: vi.fn().mockResolvedValue({
        providerId: 'awb-server',
        remoteHostId: 'awb',
        workingDir: 'awb://default',
        agentKind: 'codex',
        model: 'gpt-5-codex',
      }),
    });

    await restoreSessionForGoal('awb-codex-2', deps);
    expect(deps.maker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ agentKind: 'codex', model: 'gpt-5-codex' }),
    );
  });

  /**
   * `ssh://host/dir` 项目的 Claude 跑在 Server 的 scratch 工作区里, resume 标识
   * 存在 Server 侧。只按 remoteHostId==='awb' 判会让它恢复成空会话 —— 目标模式
   * 中途重启后，之前聊的全丢。
   */
  it('SSH projects resume from the Server like any other AWB session', async () => {
    const deps = baseDeps({
      maker: {
        getSession: vi.fn(),
        getSessionMeta: vi.fn().mockResolvedValue({
          ...META,
          agentKind: 'claude-code',
          remoteHostId: 'web-1',
          workDir: 'ssh://web-1/srv/app',
          sdkSessionId: null,
        }),
        createSession: vi.fn().mockResolvedValue(fakeSession()),
      },
      getSessionRow: vi.fn().mockResolvedValue({ providerId: null }),
    });

    await restoreSessionForGoal('session-1', deps);

    expect(deps.maker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        remoteHostId: 'web-1',
        workingDir: 'ssh://web-1/srv/app',
        resumeSessionId: 'claude-resume-from-server',
      }),
    );
  });

  it('SSH product rows keep their own host id when maker meta is gone', async () => {
    const created = { id: 'ssh-product', agentKind: 'claude-code', send: vi.fn(), onEvent: vi.fn() };
    const deps = baseDeps({
      maker: {
        getSession: vi.fn(),
        getSessionMeta: vi.fn().mockResolvedValue(null),
        createSession: vi.fn().mockResolvedValue(created),
      },
      getSessionRow: vi.fn().mockResolvedValue({
        providerId: null,
        remoteHostId: 'web-1',
        workingDir: 'ssh://web-1/srv/app',
      }),
    });

    const session = await restoreSessionForGoal('ssh-product', deps);
    expect(session).toBe(created);
    expect(deps.maker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        // 压成 'awb' 会让工作区解析错到别的项目上。
        remoteHostId: 'web-1',
        workingDir: 'ssh://web-1/srv/app',
        resumeSessionId: 'claude-resume-from-server',
      }),
    );
  });

  it('drops awb: binding markers from resumeSessionId', async () => {
    const deps = baseDeps({
      maker: {
        getSession: vi.fn(),
        getSessionMeta: vi.fn().mockResolvedValue({
          ...META,
          agentKind: 'claude-code',
          remoteHostId: 'awb',
          sdkSessionId: 'awb:sess_bound',
          workDir: 'awb://ws',
        }),
        createSession: vi.fn().mockResolvedValue(fakeSession()),
      },
    });
    await restoreSessionForGoal('session-1', deps);
    expect(deps.maker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        resumeSessionId: 'claude-resume-from-server',
      }),
    );
  });

});

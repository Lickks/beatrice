import { describe, expect, it } from 'vitest';

import {
  sortProjectsForSidebar,
  sortSessionsForSidebar,
} from '@/features/cc-agent/lib/sidebarProjectSorting';
import type { ProjectNode } from '@/features/cc-agent/lib/projectGrouping';
import type { Session } from '@/lib/ccAgent.types';

function session(partial: Partial<Session>): Session {
  const updatedAt = partial.updatedAt ?? '2026-01-01T00:00:00.000Z';
  return {
    id: partial.id ?? 's',
    userId: 'u',
    title: partial.title ?? 'session',
    workingDir: partial.workingDir ?? '/repo',
    workspaceKind: partial.workspaceKind ?? 'project',
    model: 'm',
    effort: 'medium' as Session['effort'],
    permissionMode: 'default' as Session['permissionMode'],
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 0,
    fastMode: false,
    clearedAt: null,
    pinnedAt: null,
    // 显式传 null 时保留 null（测试回落逻辑）；仅在字段缺省时默认到 updatedAt。
    userSendAt: 'userSendAt' in partial ? (partial.userSendAt ?? null) : updatedAt,
    status: partial.status ?? 'active',
    agentKind: partial.agentKind ?? 'cc',
    extraDirs: [],
    createdAt: partial.createdAt ?? '2026-01-01T00:00:00.000Z',
    updatedAt,
    _count: partial._count,
  };
}

function project(partial: Partial<ProjectNode> & Pick<ProjectNode, 'workingDir' | 'displayName'>): ProjectNode {
  const projectKey = partial.projectKey ?? `local:${partial.workingDir}`;
  return {
    projectKey,
    scope: partial.scope ?? 'local',
    remoteHostId: partial.remoteHostId ?? null,
    deviceLinkDeviceId: partial.deviceLinkDeviceId ?? null,
    deviceLinkDeviceName: partial.deviceLinkDeviceName ?? null,
    deviceLinkConnectionStatus: partial.deviceLinkConnectionStatus ?? null,
    segments: 1,
    sessions: [],
    latestActivityAt: '2026-01-01T00:00:00.000Z',
    ...partial,
  };
}

describe('sidebar project sorting', () => {
  it('applies manual project order with unranked projects after ranked projects', () => {
    const sorted = sortProjectsForSidebar(
      [
        project({ workingDir: '/p/alpha', displayName: 'alpha' }),
        project({ workingDir: '/p/beta', displayName: 'beta' }),
        project({ workingDir: '/p/gamma', displayName: 'gamma' }),
      ],
      'manual',
      ['local:/p/gamma', 'local:/p/alpha'],
    );

    expect(sorted.map((p) => p.workingDir)).toEqual(['/p/gamma', '/p/alpha', '/p/beta']);
  });

  it('sorts projects alphabetically by display name', () => {
    const sorted = sortProjectsForSidebar(
      [
        project({ workingDir: '/p/zeta', displayName: 'zeta' }),
        project({ workingDir: '/p/alpha', displayName: 'alpha' }),
        project({ workingDir: '/p/Project 2', displayName: 'Project 2' }),
        project({ workingDir: '/p/Project 10', displayName: 'Project 10' }),
      ],
      'alphabetic',
      [],
    );

    expect(sorted.map((p) => p.displayName)).toEqual(['alpha', 'Project 2', 'Project 10', 'zeta']);
  });

  it('sorts sessions by max(userSendAt, updatedAt) so agent replies re-sort', () => {
    // 排序时钟 = max(userSendAt, updatedAt)。justReplied 的用户发送更早（01-05），
    // 但 agent 回复刚落地把 updatedAt 推到 01-20，它就该算"最近有动静"。
    // time 排序最早优先 → 它排到最后。
    const justReplied = session({
      id: 'just-replied',
      userSendAt: '2026-01-05T00:00:00.000Z',
      updatedAt: '2026-01-20T00:00:00.000Z',
    });
    const laterSend = session({
      id: 'later-send',
      userSendAt: '2026-01-10T00:00:00.000Z',
      updatedAt: '2026-01-10T00:00:00.000Z',
    });

    expect(sortSessionsForSidebar([justReplied, laterSend], 'time').map((s) => s.id)).toEqual([
      'later-send',
      'just-replied',
    ]);
  });

  it('uses updatedAt when userSendAt is null', () => {
    // userSendAt == null（scheduler fire / 从未发送的会话）时 max 自然落到 updatedAt。
    const noSend = session({
      id: 'no-send',
      userSendAt: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const withSend = session({
      id: 'with-send',
      userSendAt: '2026-01-08T00:00:00.000Z',
      updatedAt: '2026-01-09T00:00:00.000Z',
    });

    // time 排序最早优先：noSend 的 01-01 早于 withSend 的 max=01-09。
    expect(sortSessionsForSidebar([withSend, noSend], 'time').map((s) => s.id)).toEqual([
      'no-send',
      'with-send',
    ]);
  });
});

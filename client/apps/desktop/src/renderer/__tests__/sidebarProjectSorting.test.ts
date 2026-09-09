import { describe, expect, it } from 'vitest';

import {
  sortProjectsForSidebar,
  sortSessionsForSidebar,
} from '@/features/cc-agent/lib/sidebarProjectSorting';
import { buildMainListEntries } from '@/features/cc-agent/lib/mainListModel';
import { sessionActivityMs } from '@/features/cc-agent/lib/dateSessionGrouping';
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

function project(
  partial: Partial<ProjectNode> & Pick<ProjectNode, 'workingDir' | 'displayName'>,
): ProjectNode {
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
      'recency',
      ['local:/p/gamma', 'local:/p/alpha'],
      'custom',
    );

    expect(sorted.map((p) => p.workingDir)).toEqual(['/p/gamma', '/p/alpha', '/p/beta']);
  });

  // 排序时钟 = max(userSendAt, updatedAt),即「这个会话最近一次有动静」——
  // 用户按下发送 bump userSendAt,agent 回复落地 / /clear / scheduler fire bump
  // updatedAt,取较新那个。原先经 sortSessionsForSidebar(…, 'time') 间接验证;
  // 'time'(最早优先)2026-08-12 用户裁决删除后,直接对时钟函数断言。
  it('takes the newer of userSendAt and updatedAt as the sort clock', () => {
    const bumpedByAgent = session({
      id: 'bumped-by-agent',
      userSendAt: '2026-01-05T00:00:00.000Z',
      updatedAt: '2026-01-20T00:00:00.000Z',
    });
    const bumpedBySend = session({
      id: 'bumped-by-send',
      userSendAt: '2026-01-10T00:00:00.000Z',
      updatedAt: '2026-01-10T00:00:00.000Z',
    });

    // agent 回复只 bump updatedAt,照样算「有动静」,时钟跟到 01-20。
    expect(sessionActivityMs(bumpedByAgent)).toBe(new Date('2026-01-20T00:00:00.000Z').getTime());
    expect(sessionActivityMs(bumpedBySend)).toBe(new Date('2026-01-10T00:00:00.000Z').getTime());
    expect(sessionActivityMs(bumpedBySend)).toBeLessThan(sessionActivityMs(bumpedByAgent));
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

    expect(sessionActivityMs(noSend)).toBe(new Date('2026-01-01T00:00:00.000Z').getTime());
    expect(sessionActivityMs(noSend)).toBeLessThan(sessionActivityMs(withSend));
  });

  // 时间档位删除后,会话顺序由调用方(mainListModel / 上游查询)决定,本函数不再重排。
  it('keeps the incoming session order for every remaining sort mode', () => {
    const a = session({ id: 'a', userSendAt: '2026-01-10T00:00:00.000Z' });
    const b = session({ id: 'b', userSendAt: '2026-01-05T00:00:00.000Z' });
    expect(sortSessionsForSidebar([a, b], 'recency').map((s) => s.id)).toEqual(['a', 'b']);
    expect(sortSessionsForSidebar([b, a], 'priority').map((s) => s.id)).toEqual(['b', 'a']);
  });
});

it('sorts project-panel tasks by creation time, with stable ties and no activity fallback', () => {
  const old = session({ id: 'old', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-09-09T00:00:00Z' });
  const a = session({ id: 'a', createdAt: '2026-02-01T00:00:00Z' });
  const b = session({ id: 'b', createdAt: a.createdAt });
  const invalid = session({ id: 'invalid', createdAt: 'invalid', updatedAt: '2026-09-09T00:00:00Z' });
  const input = [old, b, invalid, a];
  expect(sortSessionsForSidebar(input, 'created').map((s) => s.id)).toEqual(['a', 'b', 'old', 'invalid']);
  expect(input.map((s) => s.id)).toEqual(['old', 'b', 'invalid', 'a']);
});


it.each(['activity', 'custom'] as const)('keeps collapsed and expanded project ordering consistent for %s order', (projectOrder) => {
  const older = project({
    workingDir: '/older', displayName: 'older',
    sessions: [session({ id: 'older', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-09-09T00:00:00Z' })],
  });
  const newer = project({
    workingDir: '/newer', displayName: 'newer',
    sessions: [session({ id: 'newer', createdAt: '2026-02-01T00:00:00Z', updatedAt: '2026-02-01T00:00:00Z' })],
  });
  const projects = [older, newer];
  const manualOrder = [older.projectKey, newer.projectKey];
  const collapsed = sortProjectsForSidebar(projects, 'created', manualOrder, projectOrder);
  const expanded = buildMainListEntries({
    projects, dialogues: [], groupBy: 'project', groupDialogue: false,
    sortBy: 'created', projectOrder, manualProjectOrder: manualOrder,
  });
  const keys = collapsed.map((item) => item.projectKey);
  expect(keys).toEqual(projectOrder === 'custom' ? manualOrder : [...manualOrder].reverse());
  expect(keys).toEqual(expanded.map((entry) => entry.kind === 'project' ? entry.project.projectKey : 'unexpected'));
});

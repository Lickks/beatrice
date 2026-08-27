/**
 * mainListModel — 主列表混排模型单测(sidebar-redesign D 期)。
 * 覆盖:混排口径(项目行与散排对话平级竞争位置)、四种排序、对话组开关、
 * flat 平铺、手动排序只管项目行的收窄语义。
 */

import { describe, expect, it } from 'vitest';

import type { Session } from '@/lib/ccAgent.types';
import type { ProjectNode } from '../features/cc-agent/lib/projectGrouping';
import {
  buildMainListEntries,
  sessionPriorityRank,
  type MainListEntry,
} from '../features/cc-agent/lib/mainListModel';

let seq = 0;
function session(overrides: Partial<Session> & { updatedAt: string }): Session {
  seq += 1;
  return {
    id: `s${seq}`,
    userId: 'u',
    title: `session ${seq}`,
    workingDir: null,
    workspaceKind: 'dialogue',
    model: 'm',
    effort: 'high',
    permissionMode: 'ask',
    providerId: null,
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 0,
    fastMode: false,
    clearedAt: null,
    pinnedAt: null,
    userSendAt: null,
    status: 'active',
    agentKind: 'cc',
    createdAt: overrides.updatedAt,
    ...overrides,
  } as Session;
}

function project(key: string, sessions: Session[]): ProjectNode {
  return {
    projectKey: `local:${key}`,
    workingDir: key,
    displayName: key,
    scope: 'local',
    sessions,
    latestActivityAt: sessions[0]?.updatedAt ?? null,
  } as unknown as ProjectNode;
}

function labels(entries: MainListEntry[]): string[] {
  return entries.map((entry) =>
    entry.kind === 'project'
      ? `p:${entry.project.displayName}`
      : entry.kind === 'dialogue-group'
        ? 'dlg-group'
        : `s:${entry.session.title}`,
  );
}

const NO_PRIORITY = {
  runningSessionIds: new Set<string>(),
  attentionSessionIds: new Set<string>(),
};

describe('buildMainListEntries — 混排(recency)', () => {
  it('interleaves project rows and stray dialogues by latest activity', () => {
    const projNew = project('alpha', [session({ updatedAt: '2026-08-12T10:00:00Z' })]);
    const projOld = project('beta', [session({ updatedAt: '2026-08-10T10:00:00Z' })]);
    const dlgMid = session({ updatedAt: '2026-08-11T10:00:00Z', title: 'mid-dlg' });
    const entries = buildMainListEntries({
      projects: [projOld, projNew],
      dialogues: [dlgMid],
      groupBy: 'project',
      groupDialogue: false,
      sortBy: 'recency',
      manualProjectOrder: [],
    });
    // 两分钟前活跃的对话排在昨天的项目上面——项目不是特权层级。
    expect(labels(entries)).toEqual(['p:alpha', 's:mid-dlg', 'p:beta']);
  });

  it('collects dialogues into one group entry when groupDialogue is on', () => {
    const proj = project('alpha', [session({ updatedAt: '2026-08-12T10:00:00Z' })]);
    const dlgA = session({ updatedAt: '2026-08-12T12:00:00Z', title: 'a' });
    const dlgB = session({ updatedAt: '2026-08-01T00:00:00Z', title: 'b' });
    const entries = buildMainListEntries({
      projects: [proj],
      dialogues: [dlgA, dlgB],
      groupBy: 'project',
      groupDialogue: true,
      sortBy: 'recency',
      manualProjectOrder: [],
    });
    // 对话组按组内最新活动(dlgA)参与排序 → 排在项目前。
    expect(labels(entries)).toEqual(['dlg-group', 'p:alpha']);
    const group = entries[0];
    expect(group.kind === 'dialogue-group' && group.sessions).toHaveLength(2);
  });

  it('flattens project sessions to top level when groupBy is flat', () => {
    const proj = project('alpha', [
      session({ updatedAt: '2026-08-12T10:00:00Z', title: 'in-proj' }),
    ]);
    const dlg = session({ updatedAt: '2026-08-12T11:00:00Z', title: 'dlg' });
    const entries = buildMainListEntries({
      projects: [proj],
      dialogues: [dlg],
      groupBy: 'flat',
      groupDialogue: false,
      sortBy: 'recency',
      manualProjectOrder: [],
    });
    expect(labels(entries)).toEqual(['s:dlg', 's:in-proj']);
  });

  it('keeps repeated automation runs grouped when project grouping is flat', () => {
    const olderRun = session({
      updatedAt: '2026-08-10T10:00:00Z',
      title: 'automation run 1',
      source: 'scheduler',
      workspaceKind: 'project',
      workingDir: '/repo',
    });
    const newerRun = session({
      updatedAt: '2026-08-12T10:00:00Z',
      title: 'automation run 2',
      source: 'scheduler',
      workspaceKind: 'project',
      workingDir: '/repo',
    });
    const manual = session({
      updatedAt: '2026-08-11T10:00:00Z',
      title: 'manual',
      workspaceKind: 'project',
      workingDir: '/repo',
    });
    const scheduleInfo = {
      scheduleId: 'schedule-cindy-check',
      scheduleName: '自动检查 Cindy',
      unreadRunIds: [],
      hasUnreadRun: false,
      hasUnreadFailedRun: false,
      unreadFailedRunIds: [],
    };

    const entries = buildMainListEntries({
      projects: [project('/repo', [olderRun, manual, newerRun])],
      dialogues: [],
      groupBy: 'flat',
      groupDialogue: false,
      sortBy: 'recency',
      manualProjectOrder: [],
      notifications: new Set(),
      scheduleSessionIndex: new Map([
        [olderRun.id, scheduleInfo],
        [newerRun.id, scheduleInfo],
      ]),
    });

    expect(labels(entries)).toEqual(['auto:自动检查 Cindy', 's:manual']);
    const automationGroup = entries[0];
    expect(automationGroup.kind).toBe('automation-group');
    if (automationGroup.kind !== 'automation-group') throw new Error('expected automation group');
    expect(automationGroup.group.sessions.map((item) => item.id)).toEqual([
      newerRun.id,
      olderRun.id,
    ]);
  });

  it('keeps one schedule grouped after its working directory changes', () => {
    const olderRun = session({
      updatedAt: '2026-08-10T10:00:00Z',
      title: 'automation run 1',
      source: 'scheduler',
      workspaceKind: 'project',
      workingDir: '/old-repo',
    });
    const newerRun = session({
      updatedAt: '2026-08-12T10:00:00Z',
      title: 'automation run 2',
      source: 'scheduler',
      workspaceKind: 'project',
      workingDir: '/new-repo',
    });
    const scheduleInfo = {
      scheduleId: 'schedule-cindy-check',
      scheduleName: '自动检查 Cindy',
      unreadRunIds: [],
      hasUnreadRun: false,
      hasUnreadFailedRun: false,
      unreadFailedRunIds: [],
    };

    const entries = buildMainListEntries({
      projects: [
        project('/old-repo', [olderRun]),
        project('/new-repo', [newerRun]),
      ],
      dialogues: [],
      groupBy: 'flat',
      groupDialogue: false,
      sortBy: 'recency',
      manualProjectOrder: [],
      scheduleSessionIndex: new Map([
        [olderRun.id, scheduleInfo],
        [newerRun.id, scheduleInfo],
      ]),
    });

    expect(labels(entries)).toEqual(['auto:自动检查 Cindy']);
    const automationGroup = entries[0];
    expect(automationGroup.kind).toBe('automation-group');
    if (automationGroup.kind !== 'automation-group') throw new Error('expected automation group');
    expect(automationGroup.group.sessions.map((item) => item.id)).toEqual([
      newerRun.id,
      olderRun.id,
    ]);
  });

  it('groups one schedule across project and dialogue destinations before grouping dialogues', () => {
    const olderProjectRun = session({
      updatedAt: '2026-08-10T10:00:00Z',
      title: 'project run',
      source: 'scheduler',
      workspaceKind: 'project',
      workingDir: '/repo',
    });
    const newerDialogueRun = session({
      updatedAt: '2026-08-12T10:00:00Z',
      title: 'dialogue run',
      source: 'scheduler',
      workspaceKind: 'dialogue',
      workingDir: null,
    });
    const manualDialogue = session({
      updatedAt: '2026-08-11T10:00:00Z',
      title: 'manual dialogue',
    });
    const scheduleInfo = {
      scheduleId: 'schedule-cindy-check',
      scheduleName: '自动检查 Cindy',
      unreadRunIds: [],
      hasUnreadRun: false,
      hasUnreadFailedRun: false,
      unreadFailedRunIds: [],
    };

    const entries = buildMainListEntries({
      projects: [project('/repo', [olderProjectRun])],
      dialogues: [manualDialogue, newerDialogueRun],
      groupBy: 'flat',
      groupDialogue: true,
      sortBy: 'recency',
      manualProjectOrder: [],
      scheduleSessionIndex: new Map([
        [olderProjectRun.id, scheduleInfo],
        [newerDialogueRun.id, scheduleInfo],
      ]),
    });

    expect(labels(entries)).toEqual(['auto:自动检查 Cindy', 'dlg-group']);
    const automationGroup = entries[0];
    expect(automationGroup.kind).toBe('automation-group');
    if (automationGroup.kind !== 'automation-group') throw new Error('expected automation group');
    expect(automationGroup.group.sessions.map((item) => item.id)).toEqual([
      newerDialogueRun.id,
      olderProjectRun.id,
    ]);
    const dialogueGroup = entries[1];
    expect(dialogueGroup.kind).toBe('dialogue-group');
    if (dialogueGroup.kind !== 'dialogue-group') throw new Error('expected dialogue group');
    expect(dialogueGroup.sessions.map((item) => item.id)).toEqual([manualDialogue.id]);
  });

  it('keeps matching schedule ids isolated by remote device', () => {
    const runs = ['dev-a', 'dev-b'].flatMap((deviceLinkDeviceId, deviceIndex) =>
      [1, 2].map((runIndex) =>
        session({
          updatedAt: `2026-08-${10 + deviceIndex + runIndex}T10:00:00Z`,
          title: `${deviceLinkDeviceId} run ${runIndex}`,
          source: 'scheduler',
          workspaceKind: 'project',
          workingDir: '/repo',
          deviceLinkDeviceId,
        }),
      ),
    );
    const scheduleSessionIndex = new Map(
      runs.map((run) => [
        run.id,
        {
          scheduleId: 'shared-schedule-id',
          scheduleName: '远程自动检查',
          unreadRunIds: [],
          unreadFailedRunIds: [],
          hasUnreadRun: false,
          hasUnreadFailedRun: false,
        },
      ]),
    );

    const entries = buildMainListEntries({
      projects: [project('/repo-a', runs.slice(0, 2)), project('/repo-b', runs.slice(2))],
      dialogues: [],
      groupBy: 'flat',
      groupDialogue: false,
      sortBy: 'recency',
      manualProjectOrder: [],
      scheduleSessionIndex,
    });
    const groups = entries.filter(
      (entry): entry is Extract<MainListEntry, { kind: 'automation-group' }> =>
        entry.kind === 'automation-group',
    );
    expect(groups).toHaveLength(2);
    expect(new Set(groups.map((entry) => entry.group.id)).size).toBe(2);
    expect(groups.map((entry) => entry.group.legacyId)).toEqual([
      'schedule:shared-schedule-id',
      'schedule:shared-schedule-id',
    ]);
    expect(
      groups.map((entry) => new Set(entry.group.sessions.map((item) => item.deviceLinkDeviceId))),
    ).toEqual([new Set(['dev-b']), new Set(['dev-a'])]);

    const sections = splitEntriesByDevice(entries, ['dev-a', 'dev-b'], { sortBy: 'recency' });
    expect(sections.map((section) => section.deviceId)).toEqual(['dev-a', 'dev-b']);
    expect(
      sections.map((section) =>
        section.entries.flatMap((entry) => getMainListEntrySessions(entry).map((item) => item.id)),
      ),
    ).toEqual([
      runs.slice(0, 2).map((run) => run.id).reverse(),
      runs.slice(2).map((run) => run.id).reverse(),
    ]);
  });});

describe('buildMainListEntries — 排序口径', () => {
  // 2026-08-12 用户裁决:「最早优先」(旧 sortBy 'time')删除,时间排序只保留
  // 最近活动在前一档(recency,菜单文案「按时间排序」)。
  it("sorts newest-first under 'recency'", () => {
    const projNew = project('alpha', [session({ updatedAt: '2026-08-12T10:00:00Z' })]);
    const dlgOld = session({ updatedAt: '2026-08-01T10:00:00Z', title: 'old' });
    const entries = buildMainListEntries({
      projects: [projNew],
      dialogues: [dlgOld],
      groupBy: 'project',
      groupDialogue: false,
      sortBy: 'recency',
      manualProjectOrder: [],
    });
    expect(labels(entries)).toEqual(['p:alpha', 's:old']);
  });

  it("floats waiting > unread > running > rest under 'priority', recency within tiers", () => {
    // 四档对齐 Codex(waiting:0 / unread:1 / active:2 / idle:3,2026-08-13 裁决)。
    const waiting = session({ updatedAt: '2026-07-20T00:00:00Z', title: 'needs-input' });
    const unread = session({ updatedAt: '2026-08-01T00:00:00Z', title: 'done-unread' });
    const running = session({ updatedAt: '2026-08-05T00:00:00Z', title: 'running' });
    const idleNewest = session({ updatedAt: '2026-08-12T00:00:00Z', title: 'idle' });
    const ctx = {
      runningSessionIds: new Set([running.id]),
      attentionSessionIds: new Set([waiting.id, unread.id]),
      waitingSessionIds: new Set([waiting.id]),
    };
    expect(sessionPriorityRank(waiting, ctx)).toBe(0);
    expect(sessionPriorityRank(unread, ctx)).toBe(1);
    expect(sessionPriorityRank(running, ctx)).toBe(2);
    expect(sessionPriorityRank(idleNewest, ctx)).toBe(3);
    const entries = buildMainListEntries({
      projects: [],
      dialogues: [idleNewest, running, unread, waiting],
      groupBy: 'project',
      groupDialogue: false,
      sortBy: 'priority',
      manualProjectOrder: [],
      priorityContext: ctx,
    });
    expect(labels(entries)).toEqual(['s:needs-input', 's:done-unread', 's:running', 's:idle']);
  });

  it('waitingSessionIds 缺省时全部 attention 落 unread 档(老调用方零迁移)', () => {
    const attention = session({ updatedAt: '2026-08-01T00:00:00Z', title: 'attn' });
    const running = session({ updatedAt: '2026-08-05T00:00:00Z', title: 'running' });
    const ctx = {
      runningSessionIds: new Set([running.id]),
      attentionSessionIds: new Set([attention.id]),
    };
    expect(sessionPriorityRank(attention, ctx)).toBe(1);
    expect(sessionPriorityRank(running, ctx)).toBe(2);
  });

  it('a project inherits its best session priority (group floats with its members)', () => {
    const attention = session({ updatedAt: '2026-08-01T00:00:00Z', title: 'attn-in-proj' });
    const proj = project('alpha', [attention]);
    const idleDlg = session({ updatedAt: '2026-08-12T00:00:00Z', title: 'idle-dlg' });
    const entries = buildMainListEntries({
      projects: [proj],
      dialogues: [idleDlg],
      groupBy: 'project',
      groupDialogue: false,
      sortBy: 'priority',
      manualProjectOrder: [],
      priorityContext: {
        runningSessionIds: new Set<string>(),
        attentionSessionIds: new Set([attention.id]),
      },
    });
    expect(labels(entries)).toEqual(['p:alpha', 's:idle-dlg']);
  });

  it('keeps manual sort scoped to project rows; dialogues follow by recency (§9.3)', () => {
    const projA = project('alpha', [session({ updatedAt: '2026-08-01T00:00:00Z' })]);
    const projB = project('beta', [session({ updatedAt: '2026-08-12T00:00:00Z' })]);
    const dlg = session({ updatedAt: '2026-08-13T00:00:00Z', title: 'newest-dlg' });
    const entries = buildMainListEntries({
      projects: [projA, projB],
      dialogues: [dlg],
      groupBy: 'project',
      groupDialogue: false,
      sortBy: 'manual',
      manualProjectOrder: ['local:beta', 'local:alpha'],
      priorityContext: NO_PRIORITY,
    });
    // 项目按手动顺序;最新的散排对话也排在项目之后(手动排序只管项目行)。
    expect(labels(entries)).toEqual(['p:beta', 'p:alpha', 's:newest-dlg']);
  });
});

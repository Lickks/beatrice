/**
 * 项目与项目资源：类型、常量、共用数据钩子（接口见 server/control-plane/awb_cp/team/projects.py）。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

import { teamApi } from '../api';
import { useTeamEvents } from '../events';
import type { TeamRun } from '../issues/types';

export const PROJECT_STATUSES = ['planned', 'in_progress', 'paused', 'completed', 'cancelled'] as const;
export const PROJECT_PRIORITIES = ['urgent', 'high', 'medium', 'low', 'none'] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];
export type ProjectPriority = (typeof PROJECT_PRIORITIES)[number];

export interface TeamProject {
  id: string;
  space_id: string;
  title: string;
  description: string;
  icon: string;
  status: ProjectStatus;
  priority: ProjectPriority;
  lead_type: 'member' | 'employee' | null;
  lead_id: string | null;
  workflow_id?: string | null;
  start_date: string | null;
  due_date: string | null;
  created_at: string;
  issue_count: number;
  done_count: number;
  resource_count: number;
}

export type ResourceRef =
  | { source: 'git'; git_url: string; ref?: string; default_branch_hint?: string }
  | { source: 'upload'; blob_id: string }
  | { source: 'empty' }
  | { host_id: string; host_label?: string; dir: string };

export interface ResourceInput {
  kind: 'awb' | 'ssh';
  ref: ResourceRef;
  label?: string;
}

export interface TeamProjectResource extends ResourceInput {
  id: string;
  project_id: string;
  position: number;
}

/** Git = 并行（每个任务一个 worktree），其余 = 原地（同一时间只跑一次）——与服务端 resource_execution 一致。 */
export function resourceMode(res: ResourceInput): 'worktree' | 'in_place' {
  return res.kind === 'awb' && 'source' in res.ref && res.ref.source === 'git' ? 'worktree' : 'in_place';
}

export interface Actor {
  /** 小队只用来显示任务负责人的名字，不能当项目负责人 */
  type: 'member' | 'employee' | 'squad';
  id: string;
  name: string;
}

/** `member:<id>` / `employee:<id>` ↔ lead 字段。 */
export function leadKey(type: string | null, id: string | null): string {
  return type && id ? `${type}:${id}` : '';
}

export function parseLeadKey(key: string): { lead_type: string | null; lead_id: string | null } {
  const at = key.indexOf(':');
  return at > 0 ? { lead_type: key.slice(0, at), lead_id: key.slice(at + 1) } : { lead_type: null, lead_id: null };
}

/** 团队空间成员 + 数字员工（负责人候选、名字显示）+ 小队（名字显示）+ 我的角色。 */
export function useSpaceActors(spaceId: string): { actors: Actor[]; role: string; refresh: () => void } {
  const [actors, setActors] = useState<Actor[]>([]);
  const [role, setRole] = useState('');
  const refresh = useCallback(() => {
    if (!spaceId) return;
    const arr = <T,>(p: Promise<T[]>) => p.then((v) => (Array.isArray(v) ? v : [])).catch(() => [] as T[]);
    void Promise.all([
      arr(teamApi.get<Array<{ user_id: string; display_name: string; kind?: string }>>(`/team/v1/spaces/${spaceId}/members`)),
      arr(teamApi.get<Array<{ id: string; name: string }>>(`/team/v1/spaces/${spaceId}/employees`)),
      arr(teamApi.get<Array<{ id: string; name: string }>>(`/team/v1/spaces/${spaceId}/squads`)),
    ]).then(([members, employees, squads]) => {
      setActors([
        ...members.filter((m) => m.kind !== 'ai').map((m) => ({ type: 'member' as const, id: m.user_id, name: m.display_name })),
        ...employees.map((e) => ({ type: 'employee' as const, id: e.id, name: e.name })),
        ...squads.map((s) => ({ type: 'squad' as const, id: s.id, name: s.name })),
      ]);
    });
    teamApi
      .get<{ role?: string }>(`/team/v1/spaces/${spaceId}`)
      .then((s) => setRole(s?.role ?? ''))
      .catch(() => setRole(''));
  }, [spaceId]);
  useEffect(refresh, [refresh]);
  useTeamEvents((e) => {
    if (e.type === 'reset' || ['member:', 'employee:', 'squad:'].some((p) => e.type.startsWith(p))) refresh();
  });
  return { actors, role, refresh };
}

export function actorName(actors: Actor[], type: string | null, id: string | null): string {
  if (!type || !id) return '';
  return actors.find((a) => a.type === type && a.id === id)?.name ?? '';
}

export const canDeleteProject = (role: string) => role === 'owner' || role === 'admin';

/** 置顶 / 取消置顶（个人偏好，接口在第 1 项 spaces）。 */
export function usePinnedProjects(spaceId: string): { pinned: Map<string, string>; toggle: (projectId: string) => Promise<void> } {
  const [pinned, setPinned] = useState<Map<string, string>>(new Map());
  const refresh = useCallback(() => {
    if (!spaceId) return;
    teamApi
      .get<Array<{ id: string; item_type: string; item_id: string }>>(`/team/v1/spaces/${spaceId}/pins`)
      .then((pins) => setPinned(new Map(pins.filter((p) => p.item_type === 'project').map((p) => [p.item_id, p.id]))))
      .catch(() => setPinned(new Map()));
  }, [spaceId]);
  useEffect(refresh, [refresh]);
  useTeamEvents((e) => {
    if (e.type === 'reset' || e.type.startsWith('pin:')) refresh();
  });
  const toggle = useCallback(
    async (projectId: string) => {
      const pinId = pinned.get(projectId);
      if (pinId) await teamApi.del(`/team/v1/pins/${pinId}`);
      else await teamApi.post(`/team/v1/spaces/${spaceId}/pins`, { item_type: 'project', item_id: projectId });
      refresh();
    },
    [pinned, refresh, spaceId],
  );
  return { pinned, toggle };
}

/**
 * 最近一次运行失败的任务（issue_id → 那次运行）：取团队空间最近 500 次运行（接口按创建时间倒序），每个任务只看最新一次。
 * 项目详情据此写「N 条任务运行失败」。
 */
export function useFailedRuns(spaceId: string): Map<string, TeamRun> {
  const [runs, setRuns] = useState<TeamRun[]>([]);
  const load = useCallback(() => {
    if (!spaceId) return;
    // ponytail: 只看最近 500 次运行，更早失败、之后没再跑过的任务会漏；要全量就让服务端按项目给失败任务
    teamApi
      .get<TeamRun[]>(`/team/v1/spaces/${spaceId}/runs?limit=500`)
      .then((r) => setRuns(Array.isArray(r) ? r : []))
      .catch(() => setRuns([]));
  }, [spaceId]);
  useEffect(load, [load]);
  useTeamEvents((e) => {
    // 只在运行换状态时重拉（run:message 是流式消息，太频繁）
    if (e.type === 'reset' || (e.type.startsWith('run:') && e.type !== 'run:message')) load();
  });
  return useMemo(() => {
    const latest = new Map<string, TeamRun>();
    for (const r of runs) if (r.issue_id && !latest.has(r.issue_id)) latest.set(r.issue_id, r);
    return new Map([...latest].filter(([, r]) => r.status === 'failed'));
  }, [runs]);
}

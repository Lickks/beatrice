/**
 * 项目与项目资源：类型、常量、共用数据钩子（接口见 server/control-plane/awb_cp/team/projects.py）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { teamApi } from '../api';
import { useTeamEvents } from '../events';
import type { TeamRun } from '../issues/types';
import { useFailedRuns, useWorkingRuns } from '../issues/useIssues';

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

type Translate = (key: string, opts?: Record<string, unknown>) => string;

/** 运行报错（多是 git / ssh 的 stderr）挑一句人看得懂的：常见几种翻成白话，其余取最后一行 fatal / error。 */
export function runErrorDetail(error: string | null | undefined, t: Translate): string {
  if (!error) return '';
  const host = /could not resolve host(?:name)?[:\s]+([^\s'":]+)/i.exec(error);
  if (host) return t('failure.resolveHost', { host: host[1] });
  if (/authentication failed|permission denied|could not read username|returned error: 403/i.test(error)) return t('failure.auth');
  if (/repository not found|does not appear to be a git repository|returned error: 404/i.test(error)) return t('failure.notFound');
  if (/timed out/i.test(error)) return t('failure.timeout');
  const lines = error.split('\n').map((l) => l.trim()).filter(Boolean);
  const line = [...lines].reverse().find((l) => /^(fatal|error):/i.test(l)) ?? lines[lines.length - 1] ?? '';
  return line.replace(/^(fatal|error):\s*/i, '').slice(0, 200);
}

const gitRef = (res: ResourceInput) => ('source' in res.ref && res.ref.source === 'git' ? res.ref : null);

/** Git 地址里的主机（https://host/… 或 git@host:…）。 */
export function gitHost(url: string): string {
  return (/^[a-z+]+:\/\/(?:[^@/]+@)?([^/:]+)/i.exec(url) ?? /^(?:[^@/]+@)?([^:/]+):/.exec(url))?.[1] ?? '';
}

/**
 * Git 地址的格式问题（和服务端 projects.valid_git_url 同口径）：'' = 没填或合法；'invalid' = 不是 http(s) / ssh / git URL
 * 也不是 `user@host:path`；'token' = 地址里带了密码 / 令牌（服务端会拒）。
 */
export function gitUrlProblem(raw: string): '' | 'invalid' | 'token' {
  const url = raw.trim();
  if (!url) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]/i.test(url)) {
    try {
      const u = new URL(url);
      if (!['http:', 'https:', 'ssh:', 'git:'].includes(u.protocol) || !u.hostname) return 'invalid';
      return u.password ? 'token' : '';
    } catch {
      return 'invalid';
    }
  }
  if (/\s/.test(url) || url.includes('://') || url.startsWith('-')) return 'invalid';
  const colon = url.indexOf(':');
  const at = url.indexOf('@');
  return colon > 0 && colon < url.length - 1 && at < colon && colon > at + 1 ? '' : 'invalid';
}

/**
 * 把贴进来的浏览器地址栏链接拆成仓库地址 + ref（照 Multica splitGithubUrlRef，不止 GitHub）：
 * `https://host/组/仓库/tree/release/2026-09`、GitLab 的 `https://host/组/仓库/-/tree/release/2026-09` →
 * 地址 `https://host/组/仓库`、ref `release/2026-09`。只认 `/tree/`（`/blob/`、PR 链接不是检出基线，原样留给格式校验）；
 * ref 里多段按分支名整段留（`feat/x`）；带 `?` / `#` 的部分丢掉；没匹配时原样返回（含输入中的空格，不吃用户正在敲的字符）。
 */
export function splitGitUrlRef(input: string): { url: string; ref?: string } {
  const m = input.trim().match(/^(https?:\/\/[^/\s?#]+\/[^/\s?#]+(?:\/[^/\s?#]+)+?)(?:\/-)?\/tree\/([^\s?#]+)(?:[?#]\S*)?$/i);
  const ref = m?.[2].replace(/\/+$/, '');
  return m && ref ? { url: m[1].replace(/\.git$/i, ''), ref } : { url: input };
}

/** 没填名称时的卡片标题：Git 取仓库名，SSH 取最后一级目录，上传 / 空目录没有（用类型名）。 */
export function resourceTitle(res: ResourceInput): string {
  if (res.label) return res.label;
  const git = gitRef(res);
  if (git) return git.git_url.replace(/\/+$/, '').replace(/\.git$/, '').split(/[/:]/).pop() ?? '';
  if (res.kind === 'ssh' && 'dir' in res.ref) return res.ref.dir.replace(/\/+$/, '').split('/').pop() ?? '';
  return '';
}

/**
 * 这个资源最近一次「准备工作环境」失败的运行（服务端不按资源记拉取结果，这里近似）：
 * 只看项目里各任务最近一次失败、原因是 environment_prepare_failed 的运行，报错原文里出现这个资源的
 * Git 地址（去掉结尾 .git）、或「Could not resolve host: <这个资源的主机>」、或 SSH 目录，就算它。
 */
export function resourceFailure(res: ResourceInput, runs: TeamRun[]): TeamRun | undefined {
  const git = gitRef(res);
  const matches = (error: string) => {
    if (git) {
      const host = gitHost(git.git_url);
      const resolve = /could not resolve host(?:name)?[:\s]+([^\s'":]+)/i.exec(error)?.[1];
      return error.includes(git.git_url.replace(/\.git$/, '')) || (!!host && resolve === host);
    }
    return res.kind === 'ssh' && 'dir' in res.ref && !!res.ref.dir && error.includes(res.ref.dir);
  };
  return runs
    .filter((r) => r.failure_reason === 'environment_prepare_failed' && r.error && matches(r.error))
    .sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))[0];
}

export interface ProjectRunSignal {
  /** 最近一次运行失败的任务数（和任务页「运行失败」同口径） */
  failed: number;
  /** 正在这个项目的任务上干活的数字员工（去重） */
  working: string[];
}

/**
 * 项目列表每一行的运行信号：哪些项目有任务运行失败、有数字员工在干活。服务端不按项目汇总，
 * 这里用空间的运行（useFailedRuns / useWorkingRuns）加上任务所属项目拼出来。
 */
export function useProjectRunSignals(spaceId: string): Map<string, ProjectRunSignal> {
  const failedRuns = useFailedRuns(spaceId);
  const working = useWorkingRuns(spaceId);
  const [projectOf, setProjectOf] = useState<Map<string, string>>(new Map());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const load = useCallback(() => {
    if (!spaceId) return;
    // ponytail: 只看最近更新的 500 条任务属于哪个项目，更早的任务算不进来；要准就让服务端按项目给计数
    teamApi
      .get<{ issues: Array<{ id: string; project_id: string | null }> }>(
        `/team/v1/spaces/${spaceId}/issues?sort=updated_at&direction=desc&limit=500`,
      )
      .then((r) => setProjectOf(new Map((r?.issues ?? []).flatMap((i) => (i.project_id ? [[i.id, i.project_id] as const] : [])))))
      .catch(() => setProjectOf(new Map()));
  }, [spaceId]);
  useEffect(load, [load]);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  useTeamEvents((e) => {
    if (e.type !== 'reset' && !e.type.startsWith('issue:')) return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(load, 300);
  });
  return useMemo(() => {
    const out = new Map<string, ProjectRunSignal>();
    const at = (issueId: string) => {
      const project = projectOf.get(issueId);
      if (!project) return null;
      if (!out.has(project)) out.set(project, { failed: 0, working: [] });
      return out.get(project)!;
    };
    for (const id of failedRuns.keys()) {
      const s = at(id);
      if (s) s.failed += 1;
    }
    for (const [id, names] of working.byIssue) {
      const s = at(id);
      if (s) for (const n of names) if (!s.working.includes(n)) s.working.push(n);
    }
    return out;
  }, [projectOf, failedRuns, working]);
}

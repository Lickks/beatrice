/**
 * 团队模板（第 31 项）的接口形状与纯逻辑。接口见契约 9.10 / `awb_cp/team/templates.py`。
 * 快照、预览、安装结果的字段以契约描述为准，读的时候一律容错：缺字段不崩、复数 / 单数的 kind 都认。
 */
import { teamApi } from '../api';
import { templateDetailOptions, templateListOptions } from '../query/pageQueries';
import { useTeamQuery } from '../query/useTeamQuery';

export const TEMPLATE_KINDS = ['employee', 'skill', 'squad', 'project', 'autopilot', 'goal'] as const;
export type TemplateKind = (typeof TEMPLATE_KINDS)[number];

/** 发布接口的字段名：`employee` → `employee_ids` */
export const kindField = (kind: TemplateKind) => `${kind}_ids` as const;

/** 结果页跳转：员工 → `employees/<id>` 这类团队空间内路径 */
export const KIND_ROUTE: Record<TemplateKind, string> = {
  employee: 'employees',
  skill: 'skills',
  squad: 'squads',
  project: 'projects',
  autopilot: 'autopilots',
  goal: 'goals',
};

export interface TeamTemplate {
  id: string;
  name: string;
  description?: string;
  source_space_id?: string;
  source_space_name?: string;
  published_by?: string;
  published_by_name?: string;
  status?: string;
  /** `{employees: n, skills: n, ...}` */
  summary?: Partial<Record<string, number>>;
  install_count?: number;
  /** 服务端算好的「我能不能撤回」（发布人或来源团队空间 owner / admin）；没给就按「是不是我发布的」 */
  can_withdraw?: boolean;
  created_at?: string;
  /** 详情接口才有：发布时的快照 */
  content?: TemplateContent;
}

/** 快照里互相引用用 key（`e1`、`s2`…），不是团队空间里的 id */
export interface TemplateEmployee {
  key: string;
  name: string;
  avatar?: string | null;
  description?: string;
  instructions?: string;
  skill_keys?: string[];
  /** 只有变量名，值不进模板 */
  env_keys?: string[];
}
export interface TemplateSkill {
  key: string;
  name: string;
  description?: string;
  files?: { path: string }[];
}
export interface TemplateSquad {
  key: string;
  name: string;
  description?: string;
  avatar?: string | null;
  leader_key?: string | null;
  members?: { employee_key: string | null }[];
}
export interface TemplateWorkflowStep {
  status_key: string;
  status?: { name: string };
}
export interface TemplateWorkflow {
  key: string;
  name: string;
  steps?: TemplateWorkflowStep[];
}
export interface TemplateProject {
  key: string;
  title: string;
  description?: string;
  icon?: string;
  lead_key?: string | null;
  workflow_key?: string | null;
}
/** 自动化 / 目标的执行方：数字员工或小队 */
export interface TemplateActorRef {
  type: string;
  key: string | null;
}
export interface TemplateAutopilot {
  key: string;
  title: string;
  description?: string;
  assignee?: TemplateActorRef;
  triggers?: { label?: string; cron_expression?: string; timezone?: string }[];
}
export interface TemplateGoal {
  key: string;
  title: string;
  description?: string;
  owner?: TemplateActorRef;
  key_results?: { name: string; comparator?: string; target_value?: number | string | null; unit?: string }[];
}
export interface TemplateContent {
  employees?: TemplateEmployee[];
  skills?: TemplateSkill[];
  squads?: TemplateSquad[];
  projects?: TemplateProject[];
  autopilots?: TemplateAutopilot[];
  goals?: TemplateGoal[];
  workflows?: TemplateWorkflow[];
}

export interface PreviewItem {
  kind: TemplateKind;
  key: string;
  name: string;
  /** 建议名：没撞名时等于 name */
  new_name: string;
  conflict: boolean;
}

export interface CreatedItem {
  kind: TemplateKind;
  id: string;
  name: string;
}

export const templatesApi = {
  publish: (spaceId: string, body: Record<string, unknown>) =>
    teamApi.post<TeamTemplate>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/templates`, body),
  withdraw: (id: string) => teamApi.post(`/team/v1/templates/${encodeURIComponent(id)}/withdraw`, {}),
  preview: (id: string, spaceId: string) =>
    teamApi.post<{ items?: unknown[] }>(`/team/v1/templates/${encodeURIComponent(id)}/preview`, { space_id: spaceId }),
  install: (id: string, body: { space_id: string; engine: string; model: string; effort: string; renames: Record<string, string> }) =>
    teamApi.post<{ created?: unknown }>(`/team/v1/templates/${encodeURIComponent(id)}/install`, body),
};

/** 全公司已发布的模板；`template:` 事件（和 reset）由 `pageRealtime.ts` 失效 */
export function useTemplates() {
  const res = useTeamQuery<TeamTemplate[]>(templateListOptions(), []);
  return { ...res, templates: res.data };
}

/** 一个模板的详情（带快照）；`id` 为空串时不取 */
export function useTemplateDetail(id: string) {
  const res = useTeamQuery<TeamTemplate | null, TeamTemplate>(templateDetailOptions(id), null);
  return { ...res, template: res.data };
}

/** `employees` / `Employee` → `employee`；认不出来的返回 null */
export function normalizeKind(raw: unknown): TemplateKind | null {
  const k = String(raw ?? '').toLowerCase().replace(/s$/, '');
  return (TEMPLATE_KINDS as readonly string[]).includes(k) ? (k as TemplateKind) : null;
}

const str = (v: unknown) => (typeof v === 'string' ? v : v == null ? '' : String(v));

export function normalizePreview(raw: unknown): PreviewItem[] {
  const items = Array.isArray(raw) ? raw : [];
  const out: PreviewItem[] = [];
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    const r = it as Record<string, unknown>;
    const kind = normalizeKind(r.kind);
    const key = str(r.key);
    if (!kind || !key) continue;
    const name = str(r.name);
    out.push({ kind, key, name, new_name: str(r.new_name) || name, conflict: Boolean(r.conflict) });
  }
  return out;
}

/**
 * 安装结果 `created` 认三种形状：`[{kind,id,name}]`、`{employees: [{id,name}]}`、`{employees: {模板内 key: 新 id}}`
 * （最后一种名字从预览里按 key 找，改过名的用改后的）。
 */
export function normalizeCreated(raw: unknown, preview: PreviewItem[] = [], renames: Record<string, string> = {}): CreatedItem[] {
  const out: CreatedItem[] = [];
  const push = (kind: TemplateKind | null, v: unknown, key?: string) => {
    if (!kind) return;
    if (v && typeof v === 'object') {
      const r = v as Record<string, unknown>;
      const id = str(r.id);
      if (id) out.push({ kind, id, name: str(r.name ?? r.title) || id });
      return;
    }
    const id = str(v);
    if (!id) return;
    const item = preview.find((p) => p.key === key);
    out.push({ kind, id, name: (key && renames[key]) || item?.new_name || item?.name || id });
  };
  if (Array.isArray(raw)) {
    for (const v of raw) push(normalizeKind((v as Record<string, unknown> | null)?.kind), v);
  } else if (raw && typeof raw === 'object') {
    for (const [k, group] of Object.entries(raw as Record<string, unknown>)) {
      const kind = normalizeKind(k);
      if (Array.isArray(group)) group.forEach((v) => push(kind, v));
      else if (group && typeof group === 'object') for (const [key, v] of Object.entries(group)) push(kind, v, key);
    }
  }
  return out;
}

export type RenameProblem = 'empty' | 'taken' | 'duplicate';

/** 撞名的那几行最后用什么名字：改过的用改的，没改的用建议名 */
export const finalName = (item: PreviewItem, edits: Record<string, string>) => edits[item.key] ?? item.new_name;

/**
 * 改名检查（只看撞名的行）：空的不行；改回原名（还是撞）不行；和同类的另一项同名不行（不分大小写、去首尾空格）。
 */
export function renameProblems(items: PreviewItem[], edits: Record<string, string>): Record<string, RenameProblem> {
  const norm = (s: string) => s.trim().toLowerCase();
  const problems: Record<string, RenameProblem> = {};
  for (const item of items) {
    if (!item.conflict) continue;
    const name = norm(finalName(item, edits));
    if (!name) problems[item.key] = 'empty';
    else if (name === norm(item.name)) problems[item.key] = 'taken';
    else if (items.some((o) => o.key !== item.key && o.kind === item.kind && norm(o.conflict ? finalName(o, edits) : o.name) === name))
      problems[item.key] = 'duplicate';
  }
  return problems;
}

/** 安装接口的 renames：撞名的每一项都带上最后的名字（含没改过的建议名），不撞名的不带 */
export function buildRenames(items: PreviewItem[], edits: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of items) if (item.conflict) out[item.key] = finalName(item, edits).trim();
  return out;
}

/** 撤回按钮：服务端说了算；没说就看是不是我发布的 */
export function canWithdraw(tpl: TeamTemplate, myId: string | null | undefined): boolean {
  if (typeof tpl.can_withdraw === 'boolean') return tpl.can_withdraw;
  return !!myId && tpl.published_by === myId;
}

export const canManageSpace = (role: string | null | undefined) => role === 'owner' || role === 'admin';

/** 发布时勾选的一项依赖别的项（员工挂的 Skill、小队的 leader、自动化的执行员工、目标的负责人） */
export interface Dependency {
  kind: TemplateKind;
  id: string;
  name: string;
  needs: { kind: TemplateKind; id: string; name: string }[];
}

export type Selection = Record<TemplateKind, string[]>;

export const emptySelection = (): Selection => ({ employee: [], skill: [], squad: [], project: [], autopilot: [], goal: [] });

/** 已勾的项里还缺哪些依赖没勾：每个缺依赖的项一条，`needs` 只列没勾上的 */
export function missingDeps(deps: Dependency[], selection: Selection): Dependency[] {
  const out: Dependency[] = [];
  for (const dep of deps) {
    if (!selection[dep.kind].includes(dep.id)) continue;
    const needs = dep.needs.filter((n) => !selection[n.kind].includes(n.id));
    if (needs.length) out.push({ ...dep, needs });
  }
  return out;
}

/** 把缺的依赖全勾上 */
export function addMissing(selection: Selection, missing: Dependency[]): Selection {
  const next = { ...selection };
  for (const dep of missing)
    for (const n of dep.needs) if (!next[n.kind].includes(n.id)) next[n.kind] = [...next[n.kind], n.id];
  return next;
}

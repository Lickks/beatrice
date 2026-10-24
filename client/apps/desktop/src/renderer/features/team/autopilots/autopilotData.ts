/**
 * 自动化页面共用的数据：控制面 `awb_cp/team/autopilots.py` 的视图类型、路径、模板、
 * webhook 地址（token 只在创建 / 重新生成时返回一次，本次打开期间记在内存里），以及错误文案。
 */
import type { TFunction } from 'i18next';
import { useEffect, useState } from 'react';

import { decodeTeamError } from '../api';

export type AutopilotStatus = 'active' | 'paused' | 'archived';
export type ExecutionMode = 'create_issue' | 'run_only';
export type AssigneeType = 'employee' | 'squad';

export interface EventFilter {
  event: string;
  actions?: string[];
}

export interface AutopilotTrigger {
  id: string;
  autopilot_id: string;
  kind: 'schedule' | 'webhook';
  enabled: boolean;
  label: string;
  cron_expression: string | null;
  timezone: string | null;
  next_run_at: string | null;
  last_fired_at: string | null;
  has_webhook_token: boolean;
  webhook_token_hint: string | null;
  has_signing_secret: boolean;
  signing_secret_hint: string | null;
  event_filters: EventFilter[];
  created_at: string;
  /** 只在创建 / 重新生成的响应里出现 */
  webhook_token?: string;
  webhook_path?: string;
}

export interface Person {
  user_id: string;
  name: string;
}

export interface Autopilot {
  id: string;
  space_id: string;
  title: string;
  description: string;
  assignee_type: AssigneeType;
  assignee_id: string;
  assignee_name: string;
  status: AutopilotStatus;
  pause_reason: string | null;
  execution_mode: ExecutionMode;
  issue_title_template: string | null;
  project_id: string | null;
  project_title: string | null;
  subscribers: Person[];
  collaborators: Person[];
  created_by: string;
  creator_name: string;
  triggers: AutopilotTrigger[];
  next_run_at: string | null;
  last_run_at: string | null;
  last_run_status: string | null;
  created_at: string;
  updated_at: string;
  can_write?: boolean;
  can_manage_access?: boolean;
  /** 详情接口才带：最近的规则版本（改执行方 / 状态 / 模式 / Runbook / 标题模板 / 触发器） */
  rule_versions?: RuleVersion[];
}

export interface RuleVersion {
  id: string;
  created_at: string;
  actor_type: 'member' | 'system';
  actor_name: string;
  changed: string[];
}

export interface AutopilotRun {
  id: string;
  autopilot_id: string;
  trigger_id: string | null;
  source: 'schedule' | 'manual' | 'webhook';
  status: 'issue_created' | 'running' | 'completed' | 'failed' | 'skipped' | 'ignored' | 'rejected';
  issue_id: string | null;
  issue_identifier: string | null;
  issue_title: string | null;
  run_id: string | null;
  run_status: string | null;
  result: string | null;
  planned_at: string | null;
  dedupe_key: string | null;
  event: string;
  failure_reason: string | null;
  triggered_at: string;
  completed_at: string | null;
}

export const autopilotsPath = (spaceId: string) => `/team/v1/spaces/${encodeURIComponent(spaceId)}/autopilots`;
export const autopilotPath = (id: string) => `/team/v1/autopilots/${encodeURIComponent(id)}`;
export const cronPreviewPath = (spaceId: string) => `${autopilotsPath(spaceId)}/cron-preview`;

/** 投递能不能重放：签名失败的、它的运行还在排队的不行（Multica ReplayAutopilotDelivery） */
export const canReplay = (d: AutopilotRun) =>
  d.source === 'webhook' && d.status !== 'rejected' && !['queued', 'deferred'].includes(d.run_status ?? '');

/** 投递记录里不算「运行」的两种 */
export const DELIVERY_ONLY = new Set(['ignored', 'rejected']);

/** 空状态模板（Multica autopilots-page TEMPLATES），名称、简介、Runbook 在文案里 */
export const TEMPLATES = [
  { id: 'daily_news', cron: '0 9 * * *' },
  { id: 'pr_review', cron: '0 10 * * 1-5' },
  { id: 'bug_triage', cron: '0 9 * * 1-5' },
  { id: 'weekly_progress', cron: '0 17 * * 1' },
  { id: 'dependency_audit', cron: '0 8 * * 1' },
  { id: 'documentation_check', cron: '0 14 * * 1' },
] as const;
export type TemplateId = (typeof TEMPLATES)[number]['id'];

export const DEFAULT_TIMEZONE = 'Asia/Shanghai';

export function localTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || DEFAULT_TIMEZONE;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

export function autopilotErrorText(t: TFunction, error: unknown): string {
  const e = decodeTeamError(error);
  return t(`errors.${e.code}`, { defaultValue: e.message || t('errors.generic') });
}

export function formatDateTime(value: string | null | undefined, lang: string): string {
  return value ? new Date(value).toLocaleString(lang, { dateStyle: 'medium', timeStyle: 'short' }) : '';
}

// ---------------------------------------------------------------------------
// webhook 地址：控制面只存 token 的哈希，明文只在创建 / 重新生成时拿到一次
// ---------------------------------------------------------------------------

const knownTokens = new Map<string, string>();

/** 把响应里带回的一次性 token 记下来（本次打开期间可再显示、复制）。 */
export function rememberTokens(triggers: AutopilotTrigger[] | undefined): void {
  for (const tr of triggers ?? []) if (tr.webhook_token) knownTokens.set(tr.id, tr.webhook_token);
}

export function knownToken(triggerId: string): string | undefined {
  return knownTokens.get(triggerId);
}

export const WEBHOOK_PATH = '/team/hooks/autopilots/';

/** 当前登录的控制面地址（webhook 完整 URL = 它 + `/team/hooks/autopilots/<token>`）。 */
export function useControlPlaneUrl(): string {
  const [url, setUrl] = useState('');
  useEffect(() => {
    let alive = true;
    void window.electronAPI?.awb?.get?.()
      .then((snap) => {
        if (alive) setUrl(String(snap?.controlPlaneUrl ?? '').replace(/\/+$/, ''));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);
  return url;
}

// ---------------------------------------------------------------------------
// 时间表：常用选项 ↔ 5 段 cron
// ---------------------------------------------------------------------------

export type ScheduleMode = 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'hourly' | 'custom';

export interface ScheduleParts {
  mode: ScheduleMode;
  time: string; // HH:MM
  weekday: number; // 0=周日
  monthDay: number;
  minute: number;
}

const pad = (n: number) => String(n).padStart(2, '0');

export function toCron(p: ScheduleParts): string {
  const [h, m] = p.time.split(':').map((x) => Number.parseInt(x, 10) || 0);
  switch (p.mode) {
    case 'daily': return `${m} ${h} * * *`;
    case 'weekdays': return `${m} ${h} * * 1-5`;
    case 'weekly': return `${m} ${h} * * ${p.weekday}`;
    case 'monthly': return `${m} ${h} ${p.monthDay} * *`;
    case 'hourly': return `${p.minute} * * * *`;
    default: return '';
  }
}

/** 能归到常用选项的 cron 拆回去；别的一律 custom。 */
export function fromCron(cron: string): ScheduleParts {
  const base: ScheduleParts = { mode: 'custom', time: '09:00', weekday: 1, monthDay: 1, minute: 0 };
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) return base;
  const [mi, ho, dom, mon, dow] = f;
  const num = (x: string) => Number.parseInt(x, 10);
  if (/^\d+$/.test(mi) && ho === '*' && dom === '*' && mon === '*' && dow === '*') {
    return { ...base, mode: 'hourly', minute: num(mi) };
  }
  if (!/^\d+$/.test(mi) || !/^\d+$/.test(ho) || mon !== '*') return base;
  const time = `${pad(num(ho))}:${pad(num(mi))}`;
  if (dom === '*' && dow === '*') return { ...base, mode: 'daily', time };
  if (dom === '*' && dow === '1-5') return { ...base, mode: 'weekdays', time };
  if (dom === '*' && /^[0-6]$/.test(dow)) return { ...base, mode: 'weekly', time, weekday: num(dow) };
  if (/^\d+$/.test(dom) && dow === '*') return { ...base, mode: 'monthly', time, monthDay: num(dom) };
  return base;
}

/** 列表 / 详情里的一句话描述。 */
export function describeCron(t: TFunction, cron: string | null): string {
  if (!cron) return '';
  const p = fromCron(cron);
  switch (p.mode) {
    case 'daily': return t('schedule.describe.daily', { time: p.time });
    case 'weekdays': return t('schedule.describe.weekdays', { time: p.time });
    case 'weekly': return t('schedule.describe.weekly', { day: t(`schedule.days.${p.weekday}`), time: p.time });
    case 'monthly': return t('schedule.describe.monthly', { day: p.monthDay, time: p.time });
    case 'hourly': return t('schedule.describe.hourly', { minute: p.minute });
    default: return cron;
  }
}

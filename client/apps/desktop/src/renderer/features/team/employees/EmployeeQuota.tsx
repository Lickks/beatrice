/**
 * 数字员工的 Beatrice 5 小时额度（第 25 项，接口 `GET /team/v1/employees/{id}/quota`，节点上和 Solo 额度卡片同一个口径）。
 * 取不到显示「未知」，绝不显示 0；≥80% 黄色，用完红色并写几点恢复。
 *
 *   <EmployeeQuotaText employeeId={id} />            // 「剩余 150K / 1M · 已用 85% · 15:00 恢复」
 *   parseQuotaResetsAt(run.error)                     // 额度用尽报错里的恢复时间（ISO）
 */
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';

import { formatQuotaResetAt } from '@/components/status/usageCardModel';
import { formatCompactTokens } from '@/lib/usageFormat';
import { cn } from '@/lib/utils';

import { useTeamSpaceId } from '../nav';
import { teamQueryClient } from '../query/client';
import { employeeQuotaOptions } from '../query/pageQueries';

export const WINDOW_EXHAUSTED = 'quota.window_exhausted';

export interface EmployeeQuota {
  used_pct: number | null;
  /** 本窗口已用 / 上限的 token 数；不限额或取不到时为 null */
  used: number | null;
  limit: number | null;
  window_start: string | null;
  resets_at: string | null;
  state: 'ok' | 'warning' | 'exhausted' | 'unknown';
  /** 管理员没给这个账号设上限 */
  unlimited?: boolean;
}

const RESETS_RE = /\[quota\.window_exhausted(?: resets_at=([^\]\s]+))?\]/;

/** 节点写在额度用尽报错尾巴上的 `[quota.window_exhausted resets_at=<ISO>]` */
export function parseQuotaResetsAt(raw: string | null | undefined): string | null {
  return RESETS_RE.exec(raw ?? '')?.[1] ?? null;
}

export const isWindowExhausted = (text: string | null | undefined) => RESETS_RE.test(text ?? '');

/** ISO → 「15:00」（不是今天带上日期）；解析不了返回 null */
export function formatResetsAt(iso: string | null | undefined, lang?: string): string | null {
  const ms = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(ms) ? formatQuotaResetAt(ms / 1000, Date.now(), lang) : null;
}

/** 取额度；这名员工的运行结束时缓存规则失效重取。null = 还在取 */
export function useEmployeeQuota(employeeId: string): EmployeeQuota | null {
  const spaceId = useTeamSpaceId();
  return useQuery(employeeQuotaOptions(spaceId, employeeId), teamQueryClient).data ?? null;
}

export function EmployeeQuotaText({ employeeId, className }: { employeeId: string; className?: string }) {
  const { t, i18n } = useTranslation('teamEmployees');
  const q = useEmployeeQuota(employeeId);
  if (!q) return <span className={cn('text-[var(--text-tertiary)]', className)}>…</span>;
  const time = formatResetsAt(q.resets_at, i18n?.language);
  const unknown = q.state === 'unknown' || (q.used_pct == null && !q.unlimited);
  let text: string;
  let tone = '';
  let title: string | undefined;
  if (unknown) {
    text = t('quota.unknown');
    tone = 'text-[var(--text-tertiary)]';
    title = t('quota.unknownHint');
  } else if (q.unlimited) {
    text = t('quota.unlimited');
  } else if (q.state === 'exhausted') {
    text = time ? t('quota.exhausted', { time }) : t('quota.exhaustedSoon');
    tone = 'font-medium text-[var(--error-fg)]';
  } else {
    const pct = Math.floor(q.used_pct ?? 0);
    text = time ? `${t('quota.used', { pct })} · ${t('quota.resets', { time })}` : t('quota.used', { pct });
    if (q.state === 'warning') {
      tone = 'font-medium text-[var(--warning-fg)]';
      title = t('quota.warningHint');
    }
  }
  // 剩余 / 上限写在最前面，和 Solo 额度卡片「剩余 X / Y」同一个口径
  if (!unknown && q.limit != null && q.used != null) {
    const remaining = formatCompactTokens(Math.max(0, q.limit - q.used));
    text = `${t('quota.remaining', { remaining, limit: formatCompactTokens(q.limit) })} · ${text}`;
  }
  return (
    <span data-quota-state={unknown ? 'unknown' : q.state} className={cn('tabular-nums', tone, className)} title={title}>
      {text}
    </span>
  );
}

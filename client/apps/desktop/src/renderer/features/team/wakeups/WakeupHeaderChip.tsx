/**
 * 任务标题旁「在等什么」的 chip（照 Multica issues/components/issue-wakeup-header-chip.tsx）：
 * 先挑等事件 / 条件的启用规则，否则挑最早到点的定时规则；都没有时显示被平台暂停的规则。悬停看全部启用规则，点击跳到侧栏唤醒区。
 *
 *   <WakeupHeaderChip issueId={issue.id} onOpen={() => scrollToWakeups()} />
 */
import { Bell, TriangleAlert } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { useTeamEvents } from '../events';
import { useIssueCatalog } from '../issues/catalog';
import { describeTrigger, wakeupHeadline, wakeupsPath, type Wakeup } from './model';

/** Multica primaryWakeup（不含系统规则）：事件 / 条件优先，再按下次触发时间；全无时退到被暂停的。 */
export function primaryWakeup(rules: readonly Wakeup[]) {
  const enabled = rules.filter((w) => w.enabled);
  const scheduled = enabled
    .filter((w) => w.kind !== 'event')
    .sort((a, b) => Date.parse(a.next_fire_at ?? '') - Date.parse(b.next_fire_at ?? ''));
  const rule = enabled.find((w) => w.kind === 'event') ?? scheduled[0];
  if (rule) return { paused: false, rule, enabled };
  const paused = rules.find((w) => !w.enabled && w.paused_reason);
  return paused ? { paused: true, rule: paused, enabled } : null;
}

export function WakeupHeaderChip({ issueId, onOpen }: { issueId: string; onOpen: () => void }) {
  const { t } = useTranslation('teamWakeups');
  const catalog = useIssueCatalog();
  const [rules, setRules] = useState<Wakeup[]>([]);
  const load = useCallback(() => {
    teamApi
      .get<Wakeup[]>(wakeupsPath(issueId))
      .then((rows) => setRules(Array.isArray(rows) ? rows : []))
      .catch(() => setRules([]));
  }, [issueId]);
  useEffect(load, [load]);
  useTeamEvents((e) => {
    const p = (e.payload ?? {}) as { issue_id?: string };
    if (e.type === 'reset' || (e.type.startsWith('wakeup:') && p.issue_id === issueId)) load();
  });

  const primary = primaryWakeup(rules);
  if (!primary) return null;
  const names = (type: string | null | undefined, id: string | null | undefined) =>
    type && id ? catalog.actorName(type, id) : '';
  const label = primary.paused ? t('wait.paused') : wakeupHeadline(t, primary.rule, names);
  const extra = primary.paused ? 0 : primary.enabled.length - 1;
  const details = primary.paused ? (
    t(`paused.${primary.rule.paused_reason}`, { count: primary.rule.max_fires ?? primary.rule.fire_count })
  ) : (
    <div className="space-y-1 text-left">
      <p className="font-medium">{t('wait.upcoming', { count: primary.enabled.length })}</p>
      {primary.enabled.map((w) => (
        <p key={w.id}>
          {describeTrigger(t, w, names)} · {t('wake_agent', { agent: w.employee_name })}
        </p>
      ))}
    </div>
  );
  const Icon = primary.paused ? TriangleAlert : Bell;
  return (
    <Tip text={details} side="bottom" contentClassName="max-w-80">
      <button
        type="button"
        onClick={onOpen}
        aria-label={`${label}${extra > 0 ? ` +${extra}` : ''} · ${t('wait.open')}`}
        data-testid="wakeup-header-chip"
        className={cn(
          'inline-flex h-7 min-w-0 max-w-72 items-center gap-1.5 rounded-full border border-[var(--border-default)] px-2.5 text-xs hover:bg-[var(--surface-hover)]',
          primary.paused ? 'text-[var(--warning-fg)]' : 'text-[var(--text-primary)]',
        )}
      >
        <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 truncate">{label}</span>
        {extra > 0 && <span className="shrink-0 tabular-nums text-[var(--text-tertiary)]">+{extra}</span>}
      </button>
    </Tip>
  );
}

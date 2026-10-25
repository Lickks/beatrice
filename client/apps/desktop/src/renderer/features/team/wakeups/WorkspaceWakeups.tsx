/**
 * 空间唤醒清单（照 Multica autopilots/components/workspace-wakeups.tsx），自动化页的「唤醒」页签：
 * 范围 进行中 / 已暂停 / 已结束；列 规则 / 任务 / 触发 / 目标 / 来源 / 状态 / 运行状态 / 近 7 天运行；
 * 只能批量停用当前页勾选的、开着的规则（逐条调停用接口，失败的保留勾选可重试）。每 10 秒轮询一次。
 * 范围是表格上方的筛选 chip（和任务列表同款），表格和「自动化」页签是同一种卡片表格。
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { qs, teamApi } from '../api';
import { useTeamEvents } from '../events';
import { teamPath, useTeamSpaceId } from '../nav';
import { describeTrigger, wakeupPath, wakeupState, type Inventory, type InventoryRow, type WakeupScope } from './model';

const SCOPES: WakeupScope[] = ['active', 'paused', 'ended'];
const PAGE = 50;
const POLL_MS = 10_000;

function kindLabel(t: (k: string) => string, row: InventoryRow): string {
  if (row.kind === 'every' || row.kind === 'cron') return t('inventory.recurring');
  return t(row.kind === 'at' ? 'inventory.at' : 'inventory.event');
}

/** onTotal：当前范围共几条（自动化页页头「共 N 条」跟着它走） */
export function WorkspaceWakeups({ onTotal }: { onTotal?: (total: number) => void } = {}) {
  const { t } = useTranslation('teamWakeups');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const { confirm } = useConfirmDialog();
  const [scope, setScope] = useState<WakeupScope>('active');
  const [offset, setOffset] = useState(0);
  const [data, setData] = useState<Inventory | null>(null);
  const [failed, setFailed] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    teamApi
      .get<Inventory>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/wakeups${qs({ scope, offset, limit: PAGE })}`)
      .then((value) => {
        setData(value);
        setFailed(false);
      })
      .catch(() => setFailed(true));
  }, [spaceId, scope, offset]);
  useEffect(() => {
    load();
    const timer = window.setInterval(load, POLL_MS);
    return () => window.clearInterval(timer);
  }, [load]);
  useTeamEvents((e) => {
    if (e.type === 'reset' || e.type.startsWith('wakeup:')) load();
  });
  useEffect(() => {
    if (data) onTotal?.(data.total);
  }, [data, onTotal]);

  const rows = data?.wakeups ?? [];
  const selectable = rows.filter((r) => r.enabled && !r.system_rule);
  const allSelected = selectable.length > 0 && selectable.every((r) => selected.has(r.id));

  const toggle = (id: string, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  const disableSelected = async () => {
    const targets = rows.filter((r) => selected.has(r.id));
    const ok = await confirm({
      title: t('inventory.confirm_title', { count: targets.length }),
      description: t('inventory.confirm_body'),
      confirmText: t('inventory.confirm'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    setBusy(true);
    const failedIds = new Set<string>();
    for (const row of targets) {
      try {
        await teamApi.post(`${wakeupPath(row.issue_id, row.id)}/disable`);
      } catch {
        failedIds.add(row.id);
      }
    }
    setBusy(false);
    setSelected(failedIds);
    if (failedIds.size) toast.error(t('inventory.batch_partial', { succeeded: targets.length - failedIds.size, failed: failedIds.size }));
    else toast.success(t('inventory.batch_success', { count: targets.length }));
    load();
  };

  return (
    <div className="flex flex-col gap-3" data-testid="workspace-wakeups">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1" role="tablist">
          {SCOPES.map((s) => (
            <button
              key={s}
              type="button"
              role="tab"
              aria-selected={scope === s}
              onClick={() => {
                setScope(s);
                setOffset(0);
                setSelected(new Set());
              }}
              className={cn('h-7 rounded-md px-2 text-xs',
                scope === s ? 'bg-[var(--surface-chip)] font-medium' : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]')}
            >
              {t(`inventory.scopes.${s}`)} <span className="tabular-nums text-[var(--text-tertiary)]">{data?.counts[s] ?? 0}</span>
            </button>
          ))}
        </div>
        <span className="flex-1" />
        {selected.size > 0 && (
          <>
            <span className="text-12 text-[var(--text-secondary)]">{t('inventory.selected', { count: selected.size })}</span>
            <Button size="xs" variant="secondary" onClick={() => setSelected(new Set())}>
              {t('inventory.clear')}
            </Button>
            <Button size="xs" variant="secondary" tone="danger" loading={busy} onClick={() => void disableSelected()}>
              {t('inventory.disable_selected')}
            </Button>
          </>
        )}
      </div>
      {failed && <p className="text-13 text-[var(--error-fg)]">{t('inventory.load_error')}</p>}
      {data && rows.length === 0 && !failed && (
        <p className={cn(SETTINGS_CARD_CLASS, 'py-8 text-center text-13 text-[var(--text-tertiary)]')}>{t('inventory.empty')}</p>
      )}
      {rows.length > 0 && (
        <div className={cn(SETTINGS_CARD_CLASS, 'overflow-x-auto')}>
          <table className="w-full text-13">
            <thead className="text-left text-12 text-muted-foreground">
              <tr className="border-b border-[var(--settings-theme-card-border)]">
                <th className="w-8 px-3 py-2">
                  <input
                    type="checkbox"
                    aria-label={t('inventory.select_page')}
                    checked={allSelected}
                    disabled={selectable.length === 0}
                    onChange={(e) => setSelected(new Set(e.target.checked ? selectable.map((r) => r.id) : []))}
                  />
                </th>
                <th className="whitespace-nowrap px-3 py-2 font-normal">{t('inventory.rule')}</th>
                <th className="whitespace-nowrap px-3 py-2 font-normal">{t('inventory.issue')}</th>
                <th className="whitespace-nowrap px-3 py-2 font-normal">{t('inventory.trigger')}</th>
                <th className="whitespace-nowrap px-3 py-2 font-normal">{t('inventory.target')}</th>
                <th className="whitespace-nowrap px-3 py-2 font-normal">{t('inventory.source')}</th>
                <th className="whitespace-nowrap px-3 py-2 font-normal">{t('inventory.state')}</th>
                <th className="whitespace-nowrap px-3 py-2 font-normal">{t('inventory.run_state')}</th>
                <th className="whitespace-nowrap px-3 py-2 text-right font-normal">{t('inventory.runs_7d')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id} className="border-b border-[var(--settings-theme-card-border)] last:border-0 hover:bg-[var(--surface-hover)]"
                  data-testid="wakeup-inventory-row">
                  <td className="px-3 py-2.5">
                    <input
                      type="checkbox"
                      aria-label={t('inventory.select_row', { issue: row.issue_identifier, agent: row.employee_name })}
                      checked={selected.has(row.id)}
                      disabled={!row.enabled || !!row.system_rule}
                      onChange={(e) => toggle(row.id, e.target.checked)}
                    />
                  </td>
                  <td className="max-w-[240px] px-3 py-2.5">
                    <span className="line-clamp-2">
                      {row.system_rule ? t('system.title_all') : describeTrigger(t, row)}
                    </span>
                  </td>
                  <td className="max-w-[220px] px-3 py-2.5">
                    <button
                      type="button"
                      className="truncate text-left hover:underline"
                      onClick={() => navigate(teamPath(spaceId, `issues/${row.issue_id}`))}
                    >
                      <span className="text-[var(--text-tertiary)]">{row.issue_identifier}</span> {row.issue_title}
                    </button>
                  </td>
                  <td className="whitespace-nowrap px-3 py-2.5">{kindLabel(t, row)}</td>
                  <td className="whitespace-nowrap px-3 py-2.5">
                    {row.system_rule
                      ? row.employee_name
                        ? t('inventory.assignee_target', { name: row.employee_name })
                        : t('inventory.no_target')
                      : row.employee_name}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2.5">{t(`inventory.sources.${row.source}`)}</td>
                  <td className="whitespace-nowrap px-3 py-2.5">{t(`rule_states.${wakeupState(row, !row.issue_open)}`)}</td>
                  <td className="whitespace-nowrap px-3 py-2.5">{row.run_status ? t(`run_states.${row.run_status}`) : t('no_run')}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums">{row.runs_7d}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {data && data.total > PAGE && (
        <div className="flex items-center justify-end gap-2 text-12 text-[var(--text-secondary)]">
          <span>{t('inventory.results', { page: Math.floor(offset / PAGE) + 1, count: data.total })}</span>
          <Button size="xs" variant="secondary" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
            {t('inventory.previous')}
          </Button>
          <Button size="xs" variant="secondary" disabled={offset + PAGE >= data.total} onClick={() => setOffset(offset + PAGE)}>
            {t('inventory.next_page')}
          </Button>
        </div>
      )}
    </div>
  );
}

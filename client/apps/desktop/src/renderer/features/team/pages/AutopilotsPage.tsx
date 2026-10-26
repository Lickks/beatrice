/**
 * 自动化列表（照 Multica autopilots-page）：页头照 Solo 自动化页（⚡、大标题、「共 N 条」、右侧深色「新建自动化」）；
 * 页签「自动化 | 唤醒」；表格放在 Solo 设置卡片里：名称 | 执行者（小头像）| 触发器 | 模式 | 状态 | 上次运行 | 下次运行 | 创建者 | 创建时间。
 * 触发器列写类型和人话（「时间表 · 每年 1 月 1 日 09:00」），状态列是可直接切换的开关 + 带颜色的「启用 / 已暂停」，
 * 时间列是「10月26日 05:49」短格式；「上次运行」取最近一次尝试（重试过的按重试算），前面是状态点（完成绿、失败红、跳过灰），
 * 失败写「失败 · 10月26日 07:09」、悬停（应用内提示）给中文原因，还在跑的是蓝色转圈「运行中」；点了去它建的任务（仅运行的去详情的运行历史）。
 * 窗口窄于 1100（Team 共用的 useNarrowWindow）时只留 名称 | 状态开关 | 下次运行，名称下面第二行小字写「执行者 · 时间表」，
 * 上次失败再在后面写红字「失败 · 10月26日 07:09」（不被前面的省略号挤掉）；单元格不折行，放不下用省略号。
 * 页头「新建自动化」一直在；没有自动化时再给 6 个模板和「从空白开始」。收到 `autopilot:*` / `reset` 重取。「唤醒」页签是 `wakeups/WorkspaceWakeups`，
 * 页头「共 N 条」跟着当前页签走。
 */
import { Plus, Zap } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';

import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { Tip } from '@/components/ui/tooltip';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { AutopilotDialog, TemplateGrid, usePickerData, type Template } from '../autopilots/AutopilotDialog';
import {
  autopilotErrorText,
  autopilotPath,
  autopilotsPath,
  failureText,
  formatShortDateTime,
  RUN_DOT,
  scheduleSummary,
  STATUS_TEXT,
  type Autopilot,
} from '../autopilots/autopilotData';
import { TeamPage } from '../components/TeamPage';
import { useTeamEvents } from '../events';
import { ActorAvatar } from '../issues/pickers';
import { teamPath, useTeamSpaceId } from '../nav';
import { useSpace } from '../spaces/useSpace';
import { useNarrowWindow } from '../useNarrowWindow';
import { useEmployees } from '../squads/squadData';
import { WorkspaceWakeups } from '../wakeups/WorkspaceWakeups';

type Tab = 'autopilots' | 'wakeups';
type Col = 'name' | 'assignee' | 'trigger' | 'mode' | 'status' | 'lastRun' | 'nextRun' | 'creator' | 'created';

/** 时间列按「2027年1月1日 09:00」的宽度给 */
const COL_WIDTH: Record<Exclude<Col, 'name'>, number> = {
  assignee: 160, trigger: 200, mode: 80, status: 100, lastRun: 170, nextRun: 140, creator: 100, created: 140,
};
const ALL_COLS: Col[] = ['name', 'assignee', 'trigger', 'mode', 'status', 'lastRun', 'nextRun', 'creator', 'created'];
/** 窄窗口：名称（第二行写执行者 · 时间表）占大半，状态只留开关 */
const NARROW_COLS: Col[] = ['name', 'status', 'nextRun'];
const NARROW_WIDTH: Partial<Record<Col, number>> = { status: 64 };

export function AutopilotsPage() {
  const { t, i18n } = useTranslation('teamAutopilots');
  const { t: tRuns } = useTranslation('teamRuns');
  const navigate = useNavigate();
  const spaceId = useTeamSpaceId();
  const [params, setParams] = useSearchParams();
  const tab: Tab = params.get('tab') === 'wakeups' ? 'wakeups' : 'autopilots';
  const { space, members } = useSpace(spaceId);
  const employees = useEmployees(spaceId);
  const pickers = usePickerData(spaceId, employees, members, space?.name);
  const [rows, setRows] = useState<Autopilot[] | null>(null);
  const [dialog, setDialog] = useState<{ template: Template | null } | null>(null);
  const [wakeupCount, setWakeupCount] = useState<number | null>(null);
  const narrow = useNarrowWindow();

  const load = useCallback(() => {
    teamApi
      .get<Autopilot[]>(autopilotsPath(spaceId))
      .then((list) => setRows(Array.isArray(list) ? list : []))
      .catch((error) => {
        setRows([]);
        toast.error(autopilotErrorText(t, error));
      });
  }, [spaceId, t]);
  useEffect(load, [load]);
  useTeamEvents((e) => {
    if (e.type === 'reset' || (e.type.startsWith('autopilot:') && e.space_id === spaceId)) load();
  });

  const open = (id: string) => navigate(teamPath(spaceId, `autopilots/${id}`));
  /** 上次运行：建了任务去任务，否则去详情并滚到运行历史 */
  const openLastRun = (a: Autopilot) => (a.last_run_issue_id
    ? navigate(teamPath(spaceId, `issues/${a.last_run_issue_id}`))
    : navigate(teamPath(spaceId, `autopilots/${a.id}`), { state: { focus: 'history' } }));
  const lastFailed = (a: Autopilot) => a.last_run_status === 'failed';
  const lastRunTip = (a: Autopilot) => (lastFailed(a)
    ? failureText(t, tRuns, a.last_run_failure_code, a.last_run_failure_reason) || t('runStatus.failed')
    : a.last_run_status ? t(`runStatus.${a.last_run_status}`) : '');
  /** 「上次运行」：状态点 + 时间，失败写「失败 · 10月26日 07:09」、悬停给中文原因（也放进 aria-description），点了去任务 / 运行历史 */
  const lastRunCell = (a: Autopilot) => {
    if (!a.last_run_at) return '--';
    const time = formatShortDateTime(a.last_run_at, i18n.language);
    const tip = a.last_run_active ? t('runStatus.running') : lastRunTip(a);
    return (
      <Tip text={tip || null}>
        <button type="button" aria-description={tip || undefined} data-last-run={a.last_run_status ?? ''}
          data-last-run-active={a.last_run_active || undefined}
          onClick={(e) => {
            e.stopPropagation();
            openLastRun(a);
          }}
          className="flex max-w-full items-center gap-1.5 rounded hover:underline">
          {a.last_run_active
            ? <Spinner size={10} className="text-[var(--msg-link)]" />
            : <span aria-hidden className={cn('h-2 w-2 shrink-0 rounded-full', RUN_DOT[a.last_run_status ?? ''] ?? 'bg-[var(--text-secondary)]')} />}
          <span className={cn('truncate', lastFailed(a) && 'text-[var(--error-fg)]', a.last_run_active && 'text-[var(--msg-link)]')}>
            {lastFailed(a) ? `${t('runStatus.failed')} · ${time}` : a.last_run_active ? `${t('runStatus.running')} · ${time}` : time}
          </span>
        </button>
      </Tip>
    );
  };
  const setStatus = async (a: Autopilot, active: boolean) => {
    setRows((list) => list?.map((x) => (x.id === a.id ? { ...x, status: active ? 'active' : 'paused' } : x)) ?? list);
    try {
      await teamApi.patch(autopilotPath(a.id), { status: active ? 'active' : 'paused' });
      toast.success(active ? t('detail.resumed') : t('detail.paused'));
    } catch (error) {
      toast.error(autopilotErrorText(t, error));
    }
    load();
  };
  const triggerParts = (a: Autopilot) => {
    const kinds = [...new Set(a.triggers.map((tr) => t(`triggerKind.${tr.kind}`)))].join(' · ');
    const schedule = a.triggers.find((tr) => tr.kind === 'schedule');
    return { kinds, summary: schedule ? scheduleSummary(t, schedule.cron_expression, null) : '' };
  };
  /** 窄窗口名称下的第二行：有时间表写人话，否则写触发器类型 */
  const triggerLine = (a: Autopilot) => {
    if (!a.triggers.length) return t('page.noTrigger');
    const { kinds, summary } = triggerParts(a);
    return summary || kinds;
  };
  const triggerCell = (a: Autopilot) => {
    if (!a.triggers.length) return <span className="text-muted-foreground">{t('page.noTrigger')}</span>;
    const { kinds, summary } = triggerParts(a);
    return (
      <span className="flex min-w-0 items-center gap-1.5" title={summary || undefined}>
        <span className="shrink-0">{kinds}</span>
        {summary && <span className="min-w-0 truncate text-muted-foreground">{summary}</span>}
      </span>
    );
  };

  const empty = rows !== null && rows.length === 0;
  const cols = narrow ? NARROW_COLS : ALL_COLS;
  const colWidth = (c: Exclude<Col, 'name'>) => (narrow ? NARROW_WIDTH[c] : undefined) ?? COL_WIDTH[c];
  const minWidth = cols.reduce((sum, c) => sum + (c === 'name' ? (narrow ? 220 : 160) : colWidth(c)), 0);
  const assigneeText = (a: Autopilot) => (
    <>
      {a.assignee_name}
      {a.assignee_type === 'squad' && <span className="ml-1 text-11 text-muted-foreground">{t('page.squadTag')}</span>}
    </>
  );
  const count = tab === 'autopilots' ? rows?.length : wakeupCount;
  const td = 'truncate whitespace-nowrap px-3 py-2.5';
  const newButton = (
    <Button variant="cta" size="md" compact onClick={() => setDialog({ template: null })}>
      <Plus className="h-3.5 w-3.5" />
      {t('page.new')}
    </Button>
  );

  return (
    <TeamPage
      title={t('page.title')}
      icon={Zap}
      count={count != null ? t('page.count', { count }) : undefined}
      actions={newButton}
    >
      <div className="flex flex-col gap-3 px-6 py-4">
        <SegmentedControl
          aria-label={t('page.tabs')}
          value={tab}
          onValueChange={(next: Tab) => setParams(next === 'wakeups' ? { tab: 'wakeups' } : {}, { replace: true })}
          options={[
            { value: 'autopilots', label: t('page.tabAutopilots') },
            { value: 'wakeups', label: t('page.tabWakeups') },
          ]}
          className="self-start"
        />
        {tab === 'wakeups' ? (
          <>
            <p className="text-12 text-muted-foreground">{t('page.wakeupsHint')}</p>
            <WorkspaceWakeups onTotal={setWakeupCount} />
          </>
        ) : empty ? (
          <div className="flex flex-col items-center px-5 py-12">
            <Zap className="mb-3 h-10 w-10 text-muted-foreground" />
            <p className="text-14">{t('page.emptyTitle')}</p>
            <p className="mb-6 mt-1 text-12 text-muted-foreground">{t('page.emptyHint')}</p>
            <TemplateGrid className="max-w-3xl" onPick={(tpl) => setDialog({ template: tpl })} />
            <Button variant="cta" size="md" compact className="mt-4" onClick={() => setDialog({ template: null })}>
              <Plus className="h-3.5 w-3.5" />{t('page.startBlank')}
            </Button>
          </div>
        ) : (
          <div className={cn(SETTINGS_CARD_CLASS, 'overflow-x-auto')}>
            <table className="w-full table-fixed" style={{ minWidth }}>
              <colgroup>
                {cols.map((c) => <col key={c} style={c === 'name' ? undefined : { width: colWidth(c) }} />)}
              </colgroup>
              <thead>
                <tr className="border-b border-[var(--settings-theme-card-border)] text-left text-12 text-muted-foreground">
                  {cols.map((c) => <th key={c} className="truncate whitespace-nowrap px-3 py-2 font-normal">{t(`table.${c}`)}</th>)}
                </tr>
              </thead>
              <tbody>
                {(rows ?? []).map((a) => {
                  const cell: Record<Col, React.ReactNode> = {
                    name: narrow ? (
                      <span className="flex min-w-0 flex-col">
                        <span className="truncate font-medium" title={a.title}>{a.title}</span>
                        <span className="flex min-w-0 items-center gap-1 text-12 text-muted-foreground">
                          <span className="truncate">{assigneeText(a)} · {triggerLine(a)}</span>
                          {/* 窄窗口没有「上次运行」列：上次失败写在这一行最后，不被前面的省略号挤掉 */}
                          {lastFailed(a) && <span className="flex shrink-0 items-center gap-1">·{lastRunCell(a)}</span>}
                        </span>
                      </span>
                    ) : <span className="font-medium" title={a.title}>{a.title}</span>,
                    assignee: (
                      <span className="flex min-w-0 items-center gap-1.5" title={a.assignee_name}>
                        <ActorAvatar name={a.assignee_name} type={a.assignee_type} id={a.assignee_id} />
                        <span className="min-w-0 truncate">{assigneeText(a)}</span>
                      </span>
                    ),
                    trigger: triggerCell(a),
                    mode: t(`mode.${a.execution_mode}`),
                    status: (
                      <span className="flex items-center gap-2">
                        {a.status !== 'archived' && (
                          // 开关在可点的行里：点它只切状态，不进详情
                          <span className="inline-flex" onClick={(e) => e.stopPropagation()}>
                            <Switch checked={a.status === 'active'} disabled={!a.can_write}
                              aria-label={t('page.toggleStatus', { title: a.title })}
                              onCheckedChange={(on: boolean) => void setStatus(a, on)} />
                          </span>
                        )}
                        {(!narrow || a.status === 'archived') && (
                          <span className={STATUS_TEXT[a.status] ?? 'text-muted-foreground'}>{t(`status.${a.status}`)}</span>
                        )}
                      </span>
                    ),
                    lastRun: lastRunCell(a),
                    nextRun: a.next_run_at ? formatShortDateTime(a.next_run_at, i18n.language) : '--',
                    creator: a.creator_name,
                    created: formatShortDateTime(a.created_at, i18n.language),
                  };
                  return (
                    <tr key={a.id} onClick={() => open(a.id)}
                      className="cursor-pointer border-b border-[var(--settings-theme-card-border)] text-13 last:border-b-0 hover:bg-[var(--surface-hover)]">
                      {cols.map((c) => (
                        <td key={c} className={cn(td, ['lastRun', 'nextRun', 'created'].includes(c) && 'text-12 text-muted-foreground',
                          ['mode', 'creator'].includes(c) && 'text-12')}>
                          {cell[c]}
                        </td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
      <AutopilotDialog
        open={dialog !== null}
        onOpenChange={(next) => !next && setDialog(null)}
        spaceId={spaceId}
        data={pickers}
        template={dialog?.template ?? null}
        onSaved={(a) => {
          toast.success(t('dialog.created'));
          open(a.id);
        }}
      />
    </TeamPage>
  );
}

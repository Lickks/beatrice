/**
 * 自动化列表（照 Multica autopilots-page）：页签「自动化 | 唤醒」；表格 名称 | 执行者 | 触发器 | 模式 | 状态 |
 * 上次运行 | 下次运行 | 创建者 | 创建时间；没有自动化时给 6 个模板和「从空白开始」。收到 `autopilot:*` / `reset` 重取。
 * 「唤醒」页签放第 19 项的 `wakeups/WorkspaceWakeups`，组件还没有时显示占位文字。
 */
import { BarChart3, Bug, FileSearch, GitPullRequest, Newspaper, Plus, Shield, Zap, type LucideIcon } from 'lucide-react';
import { useCallback, useEffect, useState, type ComponentType } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { AutopilotDialog, usePickerData } from '../autopilots/AutopilotDialog';
import {
  autopilotErrorText,
  autopilotsPath,
  formatDateTime,
  TEMPLATES,
  type Autopilot,
  type TemplateId,
} from '../autopilots/autopilotData';
import { TeamPage } from '../components/TeamPage';
import { useTeamEvents } from '../events';
import { teamPath, useTeamSpaceId } from '../nav';
import { useEmployees, useSquadViewer } from '../squads/squadData';

const wakeupModules = import.meta.glob<{ WorkspaceWakeups?: ComponentType }>('../wakeups/WorkspaceWakeups.tsx', { eager: true });
const WorkspaceWakeups = Object.values(wakeupModules)[0]?.WorkspaceWakeups;

const TEMPLATE_ICONS: Record<TemplateId, LucideIcon> = {
  daily_news: Newspaper,
  pr_review: GitPullRequest,
  bug_triage: Bug,
  weekly_progress: BarChart3,
  dependency_audit: Shield,
  documentation_check: FileSearch,
};

type Tab = 'autopilots' | 'wakeups';

export function AutopilotsPage() {
  const { t, i18n } = useTranslation('teamAutopilots');
  const navigate = useNavigate();
  const spaceId = useTeamSpaceId();
  const [params, setParams] = useSearchParams();
  const tab: Tab = params.get('tab') === 'wakeups' ? 'wakeups' : 'autopilots';
  const { members } = useSquadViewer(spaceId);
  const employees = useEmployees(spaceId);
  const pickers = usePickerData(spaceId, employees, members);
  const [rows, setRows] = useState<Autopilot[] | null>(null);
  const [dialog, setDialog] = useState<{ template: (typeof TEMPLATES)[number] | null } | null>(null);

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
  const triggerSummary = (a: Autopilot) => {
    const kinds = [...new Set(a.triggers.map((tr) => tr.kind))];
    return kinds.length ? kinds.map((k) => t(`triggerKind.${k}`)).join(' · ') : t('page.noTrigger');
  };

  return (
    <TeamPage
      title={t('page.title')}
      actions={tab === 'autopilots' ? (
        <Button size="sm" variant="primary" onClick={() => setDialog({ template: null })}>
          <Plus size={14} className="mr-1" />{t('page.new')}
        </Button>
      ) : undefined}
    >
      <div className="flex flex-col gap-3 p-4">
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
          WorkspaceWakeups ? <WorkspaceWakeups /> : <p className="py-10 text-center text-13 text-muted-foreground">{t('page.wakeupsSoon')}</p>
        ) : rows !== null && rows.length === 0 ? (
          <div className="flex flex-col items-center px-5 py-12">
            <Zap className="mb-3 h-10 w-10 text-muted-foreground" />
            <p className="text-14">{t('page.emptyTitle')}</p>
            <p className="mb-6 mt-1 text-12 text-muted-foreground">{t('page.emptyHint')}</p>
            <div className="grid w-full max-w-3xl grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {TEMPLATES.map((tpl) => {
                const Icon = TEMPLATE_ICONS[tpl.id];
                return (
                  <button key={tpl.id} type="button" onClick={() => setDialog({ template: tpl })}
                    className="flex items-start gap-3 rounded-lg border border-[var(--border-default)] p-3 text-left transition-colors hover:bg-[var(--surface-hover)]">
                    <Icon size={18} className="mt-0.5 shrink-0 text-muted-foreground" />
                    <div className="min-w-0">
                      <div className="text-13 font-medium">{t(`templates.${tpl.id}.title`)}</div>
                      <div className="mt-0.5 line-clamp-2 text-12 text-muted-foreground">{t(`templates.${tpl.id}.summary`)}</div>
                    </div>
                  </button>
                );
              })}
            </div>
            <Button size="sm" variant="secondary" className="mt-4" onClick={() => setDialog({ template: null })}>
              <Plus size={14} className="mr-1" />{t('page.startBlank')}
            </Button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="border-b border-[var(--border-default)] text-left text-12 text-muted-foreground">
                  {(['name', 'assignee', 'trigger', 'mode', 'status', 'lastRun', 'nextRun', 'creator', 'created'] as const)
                    .map((c) => <th key={c} className="whitespace-nowrap py-2 pr-3 font-normal">{t(`table.${c}`)}</th>)}
                </tr>
              </thead>
              <tbody>
                {(rows ?? []).map((a) => (
                  <tr key={a.id} onClick={() => open(a.id)}
                    className="cursor-pointer border-b border-[var(--border-default)] text-13 hover:bg-[var(--surface-hover)]">
                    <td className="max-w-[280px] truncate py-2 pr-3 font-medium">{a.title}</td>
                    <td className="py-2 pr-3">
                      {a.assignee_name}
                      {a.assignee_type === 'squad' && <span className="ml-1 text-11 text-muted-foreground">{t('page.squadTag')}</span>}
                    </td>
                    <td className="py-2 pr-3 text-12">{triggerSummary(a)}</td>
                    <td className="py-2 pr-3 text-12">{t(`mode.${a.execution_mode}`)}</td>
                    <td className="py-2 pr-3">
                      <span className={cn('rounded px-1.5 text-11',
                        a.status === 'active' ? 'bg-[var(--success-bg)] text-[var(--success-fg)]' : 'bg-[var(--surface-chip)]')}>
                        {t(`status.${a.status}`)}
                      </span>
                    </td>
                    <td className="whitespace-nowrap py-2 pr-3 text-12 text-muted-foreground">
                      {a.last_run_at ? formatDateTime(a.last_run_at, i18n.language) : '--'}
                    </td>
                    <td className="whitespace-nowrap py-2 pr-3 text-12 text-muted-foreground">
                      {a.next_run_at ? formatDateTime(a.next_run_at, i18n.language) : '--'}
                    </td>
                    <td className="py-2 pr-3 text-12">{a.creator_name}</td>
                    <td className="whitespace-nowrap py-2 pr-3 text-12 text-muted-foreground">
                      {new Date(a.created_at).toLocaleDateString(i18n.language)}
                    </td>
                  </tr>
                ))}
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

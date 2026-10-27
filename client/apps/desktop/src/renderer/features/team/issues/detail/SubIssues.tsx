/**
 * 子任务列表：按阶段分组（阶段 1、2…，未分阶段的最后），显示每组完成数，可新建子任务。
 * 还没有子任务时照 Multica 只在描述下放一个「＋ 添加子任务」文字按钮。
 * 照 Multica：标题旁有数字员工正在跑子任务时出「头像 N 个数字员工在工作」胶囊（sub-issues-agent-working-chip），行上带「工作中」；
 * 右边「显示」开关子任务行上的优先级、标签、子任务进度、截止日期、负责人和自定义属性（sub-issue-display-store），
 * 是个人阅读偏好：所有任务共用一份，存本机，默认全开。
 */
import { Plus, SlidersHorizontal } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

import { Check } from '../../issue-views/DisplayMenu';
import { teamPath } from '../../nav';
import { useIssueCatalog } from '../catalog';
import { CreateIssueDialog } from '../CreateIssueDialog';
import { IssueRow, type CardDisplay } from '../IssueViews';
import { ActorAvatar } from '../pickers';
import type { TeamIssue } from '../types';
import { useWorkingRuns } from '../useIssues';
import type { ChildrenResult } from './useIssueDetail';

const DISPLAY_KEY = 'team.subIssueDisplay';
export const SUB_ISSUE_PROPS = ['priority', 'labels', 'childProgress', 'dueDate', 'assignee'] as const;
const DEFAULT_CARD = Object.fromEntries(SUB_ISSUE_PROPS.map((k) => [k, true])) as CardDisplay['card'];

/** 读本机存的子任务行显示设置；以后加的属性默认显示（逐项合并默认值） */
export function loadSubIssueDisplay(): Required<CardDisplay> {
  try {
    const raw = JSON.parse(localStorage.getItem(DISPLAY_KEY) || '{}') as Partial<CardDisplay>;
    return {
      card: { ...DEFAULT_CARD, ...raw.card },
      propertyIds: Array.isArray(raw.propertyIds) ? raw.propertyIds.filter((id) => typeof id === 'string') : [],
    };
  } catch {
    return { card: { ...DEFAULT_CARD }, propertyIds: [] };
  }
}

function useSubIssueDisplay() {
  const [display, setDisplay] = useState(loadSubIssueDisplay);
  const update = (next: Required<CardDisplay>) => {
    setDisplay(next);
    try {
      localStorage.setItem(DISPLAY_KEY, JSON.stringify(next));
    } catch {
      // 存不下就只留在这次
    }
  };
  return [display, update] as const;
}

function DisplayPopover({ display, onChange }: { display: Required<CardDisplay>; onChange: (d: Required<CardDisplay>) => void }) {
  const { t } = useTranslation('teamIssues');
  const { t: tv } = useTranslation('teamIssueViews');
  const catalog = useIssueCatalog();
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={t('detail.subIssueDisplay')}
          title={t('detail.subIssueDisplay')}
          className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
        >
          <SlidersHorizontal className="h-3.5 w-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-56 p-1">
        {SUB_ISSUE_PROPS.map((k) => (
          <Check key={k} checked={!!display.card[k]} onChange={() => onChange({ ...display, card: { ...display.card, [k]: !display.card[k] } })}>
            {tv(`card.${k}`)}
          </Check>
        ))}
        {catalog.properties.map((p) => (
          <Check
            key={p.id}
            checked={display.propertyIds.includes(p.id)}
            onChange={() =>
              onChange({
                ...display,
                propertyIds: display.propertyIds.includes(p.id)
                  ? display.propertyIds.filter((id) => id !== p.id)
                  : [...display.propertyIds, p.id],
              })
            }
          >
            {p.name}
          </Check>
        ))}
      </PopoverContent>
    </Popover>
  );
}

/** 「头像 N 个数字员工在工作」：只算这个任务的直接子任务上正在跑的员工，悬停列出名字 */
function WorkingChip({ employees }: { employees: { id: string; name: string }[] }) {
  const { t } = useTranslation('teamIssueViews');
  if (!employees.length) return null;
  return (
    <span
      className="inline-flex h-5 shrink-0 items-center gap-1 rounded-full bg-[color-mix(in_srgb,var(--warning-accent)_14%,transparent)] pl-0.5 pr-2 text-xs font-medium text-[var(--warning-accent)]"
      title={employees.map((e) => e.name).join('、')}
      data-testid="sub-issues-working"
    >
      <span className="flex -space-x-1" aria-hidden>
        {employees.slice(0, 3).map((e) => (
          <ActorAvatar key={e.id} name={e.name} type="employee" className="ring-1 ring-[var(--surface-elevated)]" />
        ))}
      </span>
      <span className="session-status-breathing h-1.5 w-1.5 rounded-full bg-[var(--warning-accent)]" aria-hidden />
      {t('filter.workingCount', { count: employees.length })}
    </span>
  );
}

export function SubIssues({ issue, data }: { issue: TeamIssue; data: ChildrenResult }) {
  const { t } = useTranslation('teamIssues');
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  const [display, setDisplay] = useSubIssueDisplay();
  const working = useWorkingRuns(issue.space_id);
  const byId = new Map(data.issues.map((i) => [i.id, i]));
  const employees = new Map<string, string>();
  for (const child of data.issues) for (const r of working.runsByIssue.get(child.id) ?? []) employees.set(r.employee_id, r.employee_name);
  const total = data.groups.reduce((n, g) => n + g.total, 0);
  const closed = data.groups.reduce((n, g) => n + g.closed, 0);
  const lastStage = [...data.groups].reverse().find((g) => g.stage !== null)?.stage ?? null;
  const dialog = (
    <CreateIssueDialog
      spaceId={issue.space_id}
      open={creating}
      onOpenChange={setCreating}
      defaults={{ parent_id: issue.id, project_id: issue.project_id, stage: lastStage }}
    />
  );
  if (total === 0) {
    return (
      <div className="mt-2">
        <button
          type="button"
          className="flex h-7 items-center gap-1 rounded-md px-1 text-13 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          onClick={() => setCreating(true)}
        >
          <Plus className="h-3.5 w-3.5" />
          {t('detail.addSubIssueInline')}
        </button>
        {dialog}
      </div>
    );
  }
  return (
    <section aria-label={t('detail.subIssues')} className="mt-6">
      <header className="flex items-center gap-2 pb-1">
        <h2 className="text-sm font-medium">{t('detail.subIssues')}</h2>
        <span className="text-xs text-[var(--text-tertiary)]">{t('detail.progress', { closed, total })}</span>
        <WorkingChip employees={[...employees].map(([id, name]) => ({ id, name }))} />
        <span className="flex-1" />
        <DisplayPopover display={display} onChange={setDisplay} />
        <button
          type="button"
          className="flex h-7 items-center gap-1 rounded-md px-2 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
          onClick={() => setCreating(true)}
        >
          <Plus className="h-3.5 w-3.5" />
          {t('detail.addSubIssue')}
        </button>
      </header>
      {data.groups.map((g) => (
        <div key={g.stage ?? 'none'} className="mb-2">
          {(data.groups.length > 1 || g.stage !== null) && (
            <div className="flex items-center gap-2 py-1 text-xs text-[var(--text-tertiary)]">
              {g.stage === null ? t('stage.unstaged') : t('stage.label', { n: g.stage })}
              <span>
                {g.closed}/{g.total}
              </span>
            </div>
          )}
          <div className="rounded-md border border-[var(--border-default)]">
            {g.issue_ids.map((id) => {
              const child = byId.get(id);
              return child ? (
                <IssueRow
                  key={id}
                  issue={child}
                  display={display}
                  working={working.byIssue.get(id)}
                  onOpen={(c) => navigate(teamPath(issue.space_id, `issues/${c.id}`))}
                />
              ) : null;
            })}
          </div>
        </div>
      ))}
      {dialog}
    </section>
  );
}

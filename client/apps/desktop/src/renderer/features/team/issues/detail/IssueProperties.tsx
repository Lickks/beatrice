/**
 * 任务详情右侧「属性」区：状态、负责人、优先级、项目、所属目标、阶段、日期、标签、自定义属性、父任务。
 * 属性栏收起（窄窗口）时，标题下方改放一条紧凑属性条（PropertyStrip）：状态、优先级、负责人，最右是最近一次运行。
 * 侧边预览里（`full`）照 Multica IssuePropertyPills 再多项目、开始日期（有才出）、截止日期、标签。
 */
import { Tag } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { cn } from '@/lib/utils';

import { GoalPicker } from '../../goals/GoalBits';
import { teamPath } from '../../nav';
import { IssueFlowCard } from '../../workflows/IssueFlowCard';
import { useIssueCatalog } from '../catalog';
import {
  ActorAvatar,
  AssigneePicker,
  type HandoffChoice,
  DateChip,
  DateField,
  LabelChips,
  LabelPicker,
  PriorityPicker,
  ProjectPicker,
  PropertyButton,
  PropertyEditor,
  StageField,
  StatusPicker,
} from '../pickers';
import type { TeamIssue, TeamRun } from '../types';
import { isBlocked } from '../unblock';
import { BlockedOnField } from './BlockedOn';
import { MarkDuplicateDialog } from './DuplicatesSection';
import { LatestRunChip } from './ExecutionLog';

function Row({ label, children, top }: { label: string; children: ReactNode; top?: boolean }) {
  return (
    // 值会换成多行时（标签）字段名和第一行对齐，不悬在中间
    <div className={cn('flex min-h-8 gap-2', top ? 'items-start' : 'items-center')}>
      <span className={cn('w-20 shrink-0 text-xs text-[var(--text-secondary)]', top && 'pt-2')}>{label}</span>
      <div className="flex min-w-0 flex-1 items-center">{children}</div>
    </div>
  );
}

/** 负责人：头像（数字员工在这个任务上运行时带绿点）+ 名字 */
function AssigneeField({
  issue,
  working,
  onChange,
  className,
}: {
  issue: TeamIssue;
  working?: Set<string>;
  onChange: (patch: Record<string, unknown>) => void;
  className?: string;
}) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const { assignee_type: type, assignee_id: id } = issue;
  return (
    <AssigneePicker
      type={type}
      id={id}
      onChange={(assignee_type, assignee_id) => onChange({ assignee_type, assignee_id })}
      trigger={
        <PropertyButton
          className={className}
          icon={
            type ? (
              <ActorAvatar name={catalog.actorName(type, id)} type={type} id={id} working={Boolean(id && working?.has(id))} hoverCard />
            ) : undefined
          }
          label={type ? catalog.actorName(type, id) : undefined}
          placeholder={t('assignee.none')}
        />
      }
    />
  );
}

/** 标签：横向换行，最多两行，放不下的折成「+N」（点了展开全部）；点标签区打开标签选择 */
function LabelsField({ issue, onChange }: { issue: TeamIssue; onChange: (patch: Record<string, unknown>) => void }) {
  const { t } = useTranslation('teamIssues');
  const boxRef = useRef<HTMLSpanElement>(null);
  /** 超过两行时：两行的高度、第三行起藏了几个 */
  const [clip, setClip] = useState<{ height: number; hidden: number } | null>(null);
  const [all, setAll] = useState(false);
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const measure = () => {
      const chips = [...(box.firstElementChild?.children ?? [])] as HTMLElement[];
      const tops = [...new Set(chips.map((c) => c.offsetTop))].sort((a, b) => a - b);
      const third = tops[2];
      setClip(third === undefined ? null : { height: third - 4, hidden: chips.filter((c) => c.offsetTop >= third).length });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(box);
    return () => ro.disconnect();
  }, [issue.labels]);
  return (
    <div className="flex min-w-0 flex-1 flex-col items-start">
      <LabelPicker
        value={issue.labels.map((l) => l.id)}
        onChange={(label_ids) => onChange({ label_ids })}
        trigger={
          <button
            type="button"
            className="flex min-h-7 w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-sm hover:bg-[var(--surface-hover)]"
          >
            {issue.labels.length ? (
              <span
                ref={boxRef}
                className="relative block w-full overflow-hidden"
                style={clip && !all ? { maxHeight: clip.height } : undefined}
              >
                <LabelChips labels={issue.labels} />
              </span>
            ) : (
              <>
                <Tag className="h-3.5 w-3.5 text-[var(--text-tertiary)]" />
                <span className="text-[var(--text-tertiary)]">{t('label.none')}</span>
              </>
            )}
          </button>
        }
      />
      {clip && (
        <button
          type="button"
          aria-expanded={all}
          className="ml-1 rounded px-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          title={all ? undefined : issue.labels.map((l) => l.name).join('、')}
          data-labels-more={clip.hidden}
          onClick={() => setAll((v) => !v)}
        >
          {all ? t('label.showLess') : `+${clip.hidden}`}
        </button>
      )}
    </div>
  );
}

/**
 * 属性栏收起时标题下的紧凑属性条：状态（图标 + 文字）、优先级、负责人，最右是最近一次运行的状态 chip
 * （「✓ 已完成 · 1m 19s · 查看记录」，失败时红色「运行失败 · 重试」），点 chip 打开执行记录。
 */
export function PropertyStrip({
  issue,
  runs,
  onChange,
  onRunsChanged,
  full = false,
}: {
  issue: TeamIssue;
  runs: TeamRun[];
  onChange: (patch: Record<string, unknown>, handoff?: HandoffChoice) => void;
  onRunsChanged: () => void;
  /** 侧边预览：没有属性栏，常用属性都放在这一条上 */
  full?: boolean;
}) {
  const { t } = useTranslation('teamIssues');
  const working = new Set(runs.filter((r) => r.status === 'running').map((r) => r.employee_id));
  return (
    <div className="mt-2 flex min-w-0 flex-wrap items-center gap-x-1 gap-y-1" aria-label={t('detail.properties')} data-property-strip>
      <StatusPicker
        value={issue.status}
        projectId={issue.project_id}
        issue={issue}
        onChange={(status, handoff) => onChange({ status }, handoff)}
        isDuplicate={Boolean(issue.duplicate_of)}
      />
      <PriorityPicker value={issue.priority} onChange={(priority) => onChange({ priority })} />
      <AssigneeField issue={issue} working={working} onChange={onChange} className="max-w-[12em]" />
      {full && (
        <>
          <ProjectPicker value={issue.project_id} onChange={(project_id) => onChange({ project_id })} />
          {issue.start_date && (
            <DateChip start label={t('field.startDate')} value={issue.start_date} onChange={(start_date) => onChange({ start_date })} />
          )}
          <DateChip label={t('field.dueDate')} value={issue.due_date} onChange={(due_date) => onChange({ due_date })} />
          <LabelPicker value={issue.labels.map((l) => l.id)} onChange={(label_ids) => onChange({ label_ids })} />
        </>
      )}
      <span className="flex-1" />
      <LatestRunChip runs={runs} onChanged={onRunsChanged} />
    </div>
  );
}

export function IssueProperties({
  issue,
  parent,
  runFailed,
  working,
  onChange,
  onEditUnblock,
}: {
  issue: TeamIssue;
  parent: TeamIssue | null;
  /** 受阻时点「在等」一行：改等谁 / 做什么 */
  onEditUnblock?: () => void;
  /** 正在这个任务上运行的数字员工 id（负责人头像加绿点） */
  working?: Set<string>;
  /** 最近一次运行失败（状态旁加红色「运行失败」小标） */
  runFailed?: boolean;
  /** 改某几个字段（由页面负责确认窗、乐观更新和冲突处理）；改状态经过了工作流交接确认时带 handoff */
  onChange: (patch: Record<string, unknown>, handoff?: HandoffChoice) => void;
}) {
  const { t } = useTranslation('teamIssues');
  const { t: tr } = useTranslation('teamRuns');
  const { t: tg } = useTranslation('teamGoals');
  const { t: tw } = useTranslation('teamWorkflows');
  const catalog = useIssueCatalog();
  const navigate = useNavigate();
  const properties = catalog.properties.filter((p) => !p.archived_at);
  const [markingDuplicate, setMarkingDuplicate] = useState(false);
  return (
    <section className="flex flex-col gap-0.5 px-4 py-3" aria-label={t('detail.properties')}>
      <h2 className="mb-1 text-xs font-medium text-[var(--text-secondary)]">{t('detail.properties')}</h2>
      <Row label={t('field.status')}>
        <StatusPicker
          value={issue.status}
          projectId={issue.project_id}
          issue={issue}
          onChange={(status, handoff) => onChange({ status }, handoff)}
          onMarkDuplicate={() => setMarkingDuplicate(true)}
          isDuplicate={Boolean(issue.duplicate_of)}
        />
        {runFailed && (
          <span className="ml-1 shrink-0 rounded bg-[var(--error-bg)] px-1.5 py-px text-xs text-[var(--error-fg)]" data-run-failed-tag>
            {tr('failedTag')}
          </span>
        )}
        <MarkDuplicateDialog
          issue={issue}
          open={markingDuplicate}
          onOpenChange={setMarkingDuplicate}
          onPick={(original) => onChange({ duplicate_of_issue_id: original.id })}
        />
      </Row>
      {isBlocked(issue.status) && (
        <Row label={t('field.waitingOn')}>
          <BlockedOnField issue={issue} onEdit={() => onEditUnblock?.()} />
        </Row>
      )}
      <Row label={t('field.assignee')}>
        <AssigneeField issue={issue} working={working} onChange={onChange} />
      </Row>
      <Row label={t('field.priority')}>
        <PriorityPicker value={issue.priority} onChange={(priority) => onChange({ priority })} />
      </Row>
      <Row label={t('field.project')}>
        <ProjectPicker value={issue.project_id} onChange={(project_id) => onChange({ project_id })} />
      </Row>
      <IssueFlowCard spaceId={issue.space_id} projectId={issue.project_id} currentStatus={issue.status}
        wrap={(card) => <Row label={tw('project.label')}>{card}</Row>} />
      <Row label={tg('field.goal')}>
        <GoalPicker spaceId={issue.space_id} value={issue.goal ?? null} onChange={(goal_id) => onChange({ goal_id })} />
      </Row>
      {issue.parent_id && (
        <Row label={t('field.stage')}>
          <StageField value={issue.stage} onChange={(stage) => onChange({ stage })} />
        </Row>
      )}
      <Row label={t('field.startDate')}>
        <DateField ariaLabel={t('field.startDate')} value={issue.start_date} onChange={(start_date) => onChange({ start_date })} />
      </Row>
      <Row label={t('field.dueDate')}>
        <DateField ariaLabel={t('field.dueDate')} value={issue.due_date} onChange={(due_date) => onChange({ due_date })} />
      </Row>
      <Row label={t('field.labels')} top>
        <LabelsField issue={issue} onChange={onChange} />
      </Row>
      {properties.map((p) => (
        <Row key={p.id} label={p.name}>
          <PropertyEditor
            property={p}
            value={issue.properties[p.id]}
            onChange={(value) => onChange({ properties: { [p.id]: value ?? null } })}
          />
        </Row>
      ))}
      {issue.parent_id && (
        <Row label={t('field.parent')}>
          <PropertyButton
            label={parent ? `${parent.identifier} ${parent.title}` : issue.parent_id}
            onClick={() => navigate(teamPath(issue.space_id, `issues/${issue.parent_id}`))}
          />
        </Row>
      )}
    </section>
  );
}

/** 任务详情右侧「属性」区：状态、负责人、优先级、项目、阶段、日期、标签、自定义属性、父任务。 */
import { Tag } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { teamPath } from '../../nav';
import { useIssueCatalog } from '../catalog';
import {
  AssigneePicker,
  type HandoffChoice,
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
import type { TeamIssue } from '../types';
import { MarkDuplicateDialog } from './DuplicatesSection';

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-h-8 items-center gap-2">
      <span className="w-20 shrink-0 text-xs text-[var(--text-secondary)]">{label}</span>
      <div className="flex min-w-0 flex-1 items-center">{children}</div>
    </div>
  );
}

export function IssueProperties({
  issue,
  parent,
  onChange,
}: {
  issue: TeamIssue;
  parent: TeamIssue | null;
  /** 改某几个字段（由页面负责确认窗、乐观更新和冲突处理）；改状态经过了工作流交接确认时带 handoff */
  onChange: (patch: Record<string, unknown>, handoff?: HandoffChoice) => void;
}) {
  const { t } = useTranslation('teamIssues');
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
        <MarkDuplicateDialog
          issue={issue}
          open={markingDuplicate}
          onOpenChange={setMarkingDuplicate}
          onPick={(original) => onChange({ duplicate_of_issue_id: original.id })}
        />
      </Row>
      <Row label={t('field.assignee')}>
        <AssigneePicker
          type={issue.assignee_type}
          id={issue.assignee_id}
          onChange={(assignee_type, assignee_id) => onChange({ assignee_type, assignee_id })}
        />
      </Row>
      <Row label={t('field.priority')}>
        <PriorityPicker value={issue.priority} onChange={(priority) => onChange({ priority })} />
      </Row>
      <Row label={t('field.project')}>
        <ProjectPicker value={issue.project_id} onChange={(project_id) => onChange({ project_id })} />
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
      <Row label={t('field.labels')}>
        {/* 标签多时按行换行、行高跟着撑开（默认的值按钮是固定一行高，标签会溢出压到上下行） */}
        <LabelPicker
          value={issue.labels.map((l) => l.id)}
          onChange={(label_ids) => onChange({ label_ids })}
          trigger={
            <button
              type="button"
              className="flex min-h-7 min-w-0 max-w-full items-center gap-1.5 overflow-hidden rounded-md px-1.5 py-1 text-left text-sm hover:bg-[var(--surface-hover)]"
            >
              {issue.labels.length ? (
                <LabelChips labels={issue.labels} />
              ) : (
                <>
                  <Tag className="h-3.5 w-3.5 text-[var(--text-tertiary)]" />
                  <span className="text-[var(--text-tertiary)]">{t('label.none')}</span>
                </>
              )}
            </button>
          }
        />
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

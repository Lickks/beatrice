/**
 * 新建任务对话框：标题、描述（Markdown）、状态、优先级、负责人、项目、父任务、阶段、日期、标签、附件。
 * 派给数字员工 / 小队且不在 backlog 时，提交前弹「开始 / 暂不开始」。
 * `defaults` 预填（看板某列、子任务的父任务、项目详情的项目）。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { GitBranch } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';

import { decodeTeamError, teamApi } from '../api';
import { AttachmentDraft, type UploadedBlob } from './attachments';
import { useIssueCatalog } from './catalog';
import {
  AssigneePicker,
  DateField,
  LabelPicker,
  OptionsPicker,
  PriorityPicker,
  ProjectPicker,
  PropertyButton,
  StageField,
  StatusPicker,
} from './pickers';
import { needsRunConfirm, useRunConfirm } from './runConfirm';
import type { ActorType, IssuePriority, TeamIssue } from './types';
import { useIssues } from './useIssues';

export interface IssueDraft {
  title: string;
  description: string;
  status: string;
  priority: IssuePriority;
  assignee_type: ActorType | null;
  assignee_id: string | null;
  project_id: string | null;
  parent_id: string | null;
  stage: number | null;
  start_date: string | null;
  due_date: string | null;
  label_ids: string[];
}

const EMPTY: IssueDraft = {
  title: '',
  description: '',
  status: 'todo',
  priority: 'none',
  assignee_type: null,
  assignee_id: null,
  project_id: null,
  parent_id: null,
  stage: null,
  start_date: null,
  due_date: null,
  label_ids: [],
};

function ParentPicker({
  spaceId,
  value,
  onChange,
  enabled,
}: {
  spaceId: string;
  value: string | null;
  onChange: (id: string | null) => void;
  enabled: boolean;
}) {
  const { t } = useTranslation('teamIssues');
  const { issues } = useIssues(spaceId, { sort: 'updated_at', direction: 'desc' }, { enabled });
  const current = issues.find((i) => i.id === value);
  return (
    <OptionsPicker
      ariaLabel={t('field.parent')}
      options={[
        { value: 'none', label: t('parent.none') },
        ...issues.map((i) => ({ value: i.id, label: `${i.identifier} ${i.title}` })),
      ]}
      selected={[value ?? 'none']}
      onSelect={(v) => onChange(v === 'none' ? null : v)}
      trigger={
        <PropertyButton
          icon={<GitBranch className="h-3.5 w-3.5 text-[var(--text-tertiary)]" />}
          label={current ? `${current.identifier} ${current.title}` : value ? value : undefined}
          placeholder={t('parent.none')}
        />
      }
    />
  );
}

export function CreateIssueDialog({
  spaceId,
  open,
  onOpenChange,
  defaults,
  onCreated,
}: {
  spaceId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  defaults?: Partial<IssueDraft>;
  onCreated?: (issue: TeamIssue) => void;
}) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const ask = useRunConfirm();
  const [draft, setDraft] = useState<IssueDraft>({ ...EMPTY, ...defaults });
  const [files, setFiles] = useState<UploadedBlob[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setDraft({ ...EMPTY, ...defaults });
      setFiles([]);
      setError(null);
    }
    // defaults 只在打开时取一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const set = <K extends keyof IssueDraft>(key: K, value: IssueDraft[K]) => setDraft((d) => ({ ...d, [key]: value }));

  const submit = async () => {
    if (!draft.title.trim() || busy) return;
    let suppress = false;
    if (needsRunConfirm(null, draft, (k) => catalog.status(k)?.category)) {
      const choice = await ask(catalog.actorName(draft.assignee_type, draft.assignee_id));
      if (!choice) return;
      suppress = choice === 'suppress';
    }
    setBusy(true);
    try {
      const body: Record<string, unknown> = {
        ...draft,
        title: draft.title.trim(),
        stage: draft.parent_id ? draft.stage : null,
        attachment_ids: files.map((f) => f.id),
      };
      if (suppress) body.suppress_run = true;
      const issue = await teamApi.post<TeamIssue>(`/team/v1/spaces/${spaceId}/issues`, body);
      onOpenChange(false);
      onCreated?.(issue);
    } catch (e) {
      setError(decodeTeamError(e).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-fit max-h-[85vh] w-[640px] max-w-[calc(100vw-32px)] flex-col gap-3 p-4"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void submit();
          }}
        >
          <Dialog.Title className="text-sm font-medium">{t('create.title')}</Dialog.Title>
          <input
            autoFocus
            aria-label={t('field.title')}
            placeholder={t('create.titlePlaceholder')}
            className="bg-transparent text-lg font-medium outline-none"
            value={draft.title}
            onChange={(e) => set('title', e.target.value)}
          />
          <textarea
            aria-label={t('field.description')}
            placeholder={t('create.descriptionPlaceholder')}
            className="min-h-[120px] resize-y bg-transparent text-sm outline-none"
            value={draft.description}
            onChange={(e) => set('description', e.target.value)}
          />
          <div className="flex flex-wrap items-center gap-1 border-t border-[var(--border-default)] pt-2">
            <StatusPicker value={draft.status} projectId={draft.project_id} onChange={(v) => set('status', v)} />
            <PriorityPicker value={draft.priority} onChange={(v) => set('priority', v)} />
            <AssigneePicker
              type={draft.assignee_type}
              id={draft.assignee_id}
              onChange={(type, id) => setDraft((d) => ({ ...d, assignee_type: type, assignee_id: id }))}
            />
            <ProjectPicker value={draft.project_id} onChange={(v) => set('project_id', v)} />
            <ParentPicker spaceId={spaceId} value={draft.parent_id} onChange={(v) => set('parent_id', v)} enabled={open} />
            {draft.parent_id && <StageField value={draft.stage} onChange={(v) => set('stage', v)} />}
            <LabelPicker value={draft.label_ids} onChange={(v) => set('label_ids', v)} />
            <DateField ariaLabel={t('field.startDate')} value={draft.start_date} onChange={(v) => set('start_date', v)} />
            <DateField ariaLabel={t('field.dueDate')} value={draft.due_date} onChange={(v) => set('due_date', v)} />
          </div>
          <div className="flex items-center gap-2">
            <AttachmentDraft spaceId={spaceId} value={files} onChange={setFiles} />
            <span className="flex-1" />
            {error && <span className="text-xs text-[var(--error-fg)]">{error}</span>}
            <Button variant="secondary" size="sm" onClick={() => onOpenChange(false)}>
              {t('action.cancel')}
            </Button>
            <Button variant="primary" size="sm" disabled={!draft.title.trim()} loading={busy} onClick={() => void submit()}>
              {t('create.submit')}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/**
 * 新建任务对话框（版式照 Solo「创建自动化」，行为照 Multica create-issue）：标题、描述（Markdown，随内容增高，可预览）、
 * 状态、优先级、负责人、项目、父任务、阶段、日期、标签、附件。右上角展开 / 关闭；底部「继续创建」开关、Ctrl+Enter 创建。
 * 派给数字员工 / 小队且不在 backlog 时，提交前弹「开始 / 暂不开始」。
 * `defaults` 预填（看板某列、子任务的父任务、项目详情的项目）；不带预填打开时恢复上次没提交的草稿（Esc / 关掉不丢）。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { GitBranch, Maximize2, Minimize2, X } from 'lucide-react';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../api';
import { AttachmentDraft, type UploadedBlob } from './attachments';
import { useIssueCatalog } from './catalog';
import {
  AssigneePicker,
  DateChip,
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

// 预览才用得到 Markdown 渲染器，按需加载，不把它拖进每个引用新建对话框的页面
const TeamMarkdown = lazy(() => import('./mentions').then((m) => ({ default: m.TeamMarkdown })));

const SUBMIT_KEYS = window.electronAPI?.platform === 'darwin' ? '⌘ ↵' : 'Ctrl ↵';

/** 每个团队空间一份没提交的草稿（只在内存里，重启客户端就没了） */
const drafts = new Map<string, IssueDraft>();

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
  const [expanded, setExpanded] = useState(false);
  const [preview, setPreview] = useState(false);
  const [another, setAnother] = useState(false);
  /** 不带预填打开的才记草稿（子任务、看板某列这类带预填的不覆盖它） */
  const keepDraft = useRef(false);

  useEffect(() => {
    if (open) {
      keepDraft.current = !defaults || Object.keys(defaults).length === 0;
      setDraft(keepDraft.current ? (drafts.get(spaceId) ?? EMPTY) : { ...EMPTY, ...defaults });
      setFiles([]);
      setError(null);
      setPreview(false);
    }
    // defaults 只在打开时取一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const update = (patch: Partial<IssueDraft>) =>
    setDraft((d) => {
      const next = { ...d, ...patch };
      if (keepDraft.current) drafts.set(spaceId, next);
      return next;
    });
  const set = <K extends keyof IssueDraft>(key: K, value: IssueDraft[K]) => update({ [key]: value } as Partial<IssueDraft>);

  const submit = async () => {
    if (!draft.title.trim() || busy) return;
    let suppress = false;
    if (needsRunConfirm(null, draft, (k) => catalog.status(k)?.category)) {
      const choice = await ask(catalog.actorName(draft.assignee_type, draft.assignee_id), 'assign');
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
      drafts.delete(spaceId);
      if (another) {
        // 继续创建：留着属性，清掉标题、描述和附件
        update({ title: '', description: '' });
        setFiles([]);
        setPreview(false);
      } else {
        onOpenChange(false);
      }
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
          className={cn(
            'modal-panel fixed inset-0 z-[10000] m-auto flex h-fit max-w-[calc(100vw-32px)] flex-col',
            expanded ? 'max-h-[92vh] w-[960px]' : 'max-h-[85vh] w-[680px]',
          )}
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void submit();
          }}
        >
          <header className="flex shrink-0 items-start gap-2 pb-2 pl-6 pr-4 pt-5">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <Dialog.Title className="text-[22px] font-normal leading-tight text-[var(--msg-assistant-text)]">
                {t('create.title')}
              </Dialog.Title>
              <p className="text-sm text-[var(--cmd-palette-item-meta)]">{t('create.subtitle')}</p>
            </div>
            <button
              type="button"
              aria-label={expanded ? t('create.collapse') : t('create.expand')}
              title={expanded ? t('create.collapse') : t('create.expand')}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--cmd-palette-item-meta)] hover:bg-[var(--confirm-btn-secondary-hover)]"
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
            </button>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label={t('action.close')}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--cmd-palette-item-meta)] hover:bg-[var(--confirm-btn-secondary-hover)]"
              >
                <X size={16} />
              </button>
            </Dialog.Close>
          </header>
          <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-6 pb-2">
            <input
              autoFocus
              aria-label={t('field.title')}
              placeholder={t('create.titlePlaceholder')}
              className="bg-transparent py-1 text-lg font-medium outline-none"
              value={draft.title}
              onChange={(e) => set('title', e.target.value)}
            />
            <div className="relative">
              {draft.description.trim() && (
                <button
                  type="button"
                  aria-pressed={preview}
                  className="absolute right-0 top-0 z-[1] h-6 rounded-full px-2 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
                  onClick={() => setPreview((v) => !v)}
                >
                  {preview ? t('create.edit') : t('create.preview')}
                </button>
              )}
              {preview ? (
                <div
                  className={cn('overflow-y-auto pr-12 text-sm', expanded ? 'min-h-[320px]' : 'min-h-[120px]')}
                  onDoubleClick={() => setPreview(false)}
                >
                  <Suspense fallback={null}>
                    <TeamMarkdown content={draft.description} />
                  </Suspense>
                </div>
              ) : (
                <textarea
                  aria-label={t('field.description')}
                  placeholder={t('create.descriptionPlaceholder')}
                  // 随内容增高，到上限再滚动
                  className={cn(
                    'w-full resize-none bg-transparent pr-12 text-sm leading-relaxed outline-none [field-sizing:content]',
                    expanded ? 'min-h-[320px] max-h-[60vh]' : 'min-h-[120px] max-h-[45vh]',
                  )}
                  value={draft.description}
                  onChange={(e) => set('description', e.target.value)}
                />
              )}
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1 border-t border-[var(--border-default)] px-5 py-2">
            <StatusPicker value={draft.status} projectId={draft.project_id} onChange={(v) => set('status', v)} />
            <PriorityPicker value={draft.priority} onChange={(v) => set('priority', v)} />
            <AssigneePicker
              type={draft.assignee_type}
              id={draft.assignee_id}
              onChange={(type, id) => update({ assignee_type: type, assignee_id: id })}
            />
            <ProjectPicker value={draft.project_id} onChange={(v) => set('project_id', v)} />
            <ParentPicker spaceId={spaceId} value={draft.parent_id} onChange={(v) => set('parent_id', v)} enabled={open} />
            {draft.parent_id && <StageField value={draft.stage} onChange={(v) => set('stage', v)} />}
            <LabelPicker value={draft.label_ids} onChange={(v) => set('label_ids', v)} />
            <DateChip start label={t('field.startDate')} value={draft.start_date} onChange={(v) => set('start_date', v)} />
            <DateChip label={t('field.dueDate')} value={draft.due_date} onChange={(v) => set('due_date', v)} />
          </div>
          <div className="flex shrink-0 items-center gap-2 px-5 pb-4 pt-2">
            <AttachmentDraft spaceId={spaceId} value={files} onChange={setFiles} />
            <span className="flex-1" />
            {error && <span className="text-xs text-[var(--error-fg)]">{error}</span>}
            <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--text-secondary)]">
              <Switch checked={another} onCheckedChange={setAnother} aria-label={t('create.another')} />
              {t('create.another')}
            </label>
            <Button variant="secondary" size="md" onClick={() => onOpenChange(false)}>
              {t('action.cancel')}
            </Button>
            <Button
              variant="cta"
              size="md"
              aria-label={t('create.submit')}
              disabled={!draft.title.trim()}
              loading={busy}
              onClick={() => void submit()}
            >
              <span>{t('create.submit')}</span>
              <kbd aria-hidden className="rounded border border-current/30 px-1 font-sans text-[11px] opacity-70">
                {SUBMIT_KEYS}
              </kbd>
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

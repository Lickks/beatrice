/**
 * 新建项目（照 Multica 建项目对话框，遮罩、宽度、标题区、底栏和「新建任务」一致）：图标按钮 + 大号名称、描述，
 * 一行属性按钮（状态、优先级、负责人、起止日期），描述和项目详情的描述同一个所见即所得编辑器（`@`、任务编号、粘贴 / 拖入文件的上传占位都一样，
 * 还有没传完的占位时「创建」不可点），资源直接在对话框里添加（不再叠第二层弹窗；
 * 内嵌表单的按钮叫「移除此资源 / 完成」，和底部「取消 / 创建」分开）。表单里填好、没点「完成」的资源也随「创建」一起提交，
 * 表单下面写明这一点；Git 地址格式不对时「创建」不可点。Ctrl/⌘ + 回车创建。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { Plus, X } from 'lucide-react';
import { lazy, Suspense, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';

import { teamApi } from '../api';
import { FileDropOverlay, FileUploadButton, useFileDropZone } from '../issues/attachments';
import { resolveIssueRef } from '../issues/detail/CommentComposer';
import { useMentionPicker } from '../issues/detail/useMentionPicker';
import { DialogHeader } from '../issues/DialogHeader';
import { DateChip } from '../issues/pickers';
import { WrapPath } from './controls';
import { LeadPicker, ProjectIconPicker, ProjectPriorityPicker, ProjectStatusPicker } from './pickers';
import { type Actor, type ProjectPriority, type ProjectStatus, type ResourceInput, type TeamProject, parseLeadKey, resourceTitle } from './model';
import { embedProjectFile } from './ProjectDescription';
import { ModeBadge, ResourceForm, resourceSummary } from './ResourceDialog';

const CommentEditor = lazy(() => import('../comments/CommentEditor').then((m) => ({ default: m.CommentEditor })));

const SUBMIT_KEYS = window.electronAPI?.platform === 'darwin' ? '⌘ ↵' : 'Ctrl ↵';

export function CreateProjectDialog({
  open,
  onOpenChange,
  spaceId,
  actors,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceId: string;
  actors: Actor[];
  onCreated: (project: TeamProject) => void;
}) {
  const { t } = useTranslation('teamProjects');
  const [title, setTitle] = useState('');
  const [icon, setIcon] = useState('');
  const [description, setDescription] = useState('');
  /** 换一份描述（每次打开）时重建编辑器 */
  const [editorKey, setEditorKey] = useState(0);
  const [uploading, setUploading] = useState(false);
  const picker = useMentionPicker({ spaceId, placement: 'below' });
  /** 粘贴 / 拖入（弹窗任何位置）/ 回形针选的文件都在描述光标处放占位上传（没聚焦过接在末尾） */
  const attach = (files: File[]) => picker.editor.current?.uploadFiles(files);
  const drop = useFileDropZone(attach, open);
  const [status, setStatus] = useState<ProjectStatus>('planned');
  const [priority, setPriority] = useState<ProjectPriority>('none');
  const [lead, setLead] = useState('');
  const [startDate, setStartDate] = useState<string | null>(null);
  const [dueDate, setDueDate] = useState<string | null>(null);
  const [resources, setResources] = useState<ResourceInput[]>([]);
  const [addingResource, setAddingResource] = useState(false);
  /** 内嵌表单里填着、还没点「完成」的资源，和它的 Git 地址格式是否不对 */
  const [draft, setDraft] = useState<{ input: ResourceInput | null; invalid: boolean }>({ input: null, invalid: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setTitle('');
    setIcon('');
    setDescription('');
    setEditorKey((k) => k + 1);
    setUploading(false);
    setStatus('planned');
    setPriority('none');
    setLead('');
    setStartDate(null);
    setDueDate(null);
    setResources([]);
    setAddingResource(false);
    setError('');
  }, [open]);
  const pending = addingResource ? draft : { input: null, invalid: false };
  const canCreate = !!title.trim() && !busy && !pending.invalid && !uploading;

  const submit = async () => {
    if (!canCreate) return;
    setBusy(true);
    setError('');
    try {
      const project = await teamApi.post<TeamProject>(`/team/v1/spaces/${spaceId}/projects`, {
        title: title.trim(),
        icon: icon.trim(),
        description,
        status,
        priority,
        ...parseLeadKey(lead),
        start_date: startDate,
        due_date: dueDate,
        resources: pending.input ? [...resources, pending.input] : resources,
      });
      onOpenChange(false);
      onCreated(project);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-fit max-h-[80vh] w-[760px] max-w-[calc(100vw-32px)] flex-col"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void submit();
          }}
          {...drop.dropZoneProps}
        >
          {drop.isDragOver && <FileDropOverlay />}
          <DialogHeader title={t('page.new')} subtitle={t('page.emptyHint')} />
          <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-6 pb-3">
            <div className="flex items-center gap-2">
              <ProjectIconPicker value={icon} onChange={setIcon} />
              <input
                autoFocus
                aria-label={t('field.title')}
                placeholder={t('create.titlePlaceholder')}
                className="min-w-0 flex-1 bg-transparent py-1 text-lg font-medium outline-none placeholder:text-[var(--chat-input-placeholder-subtle)]"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submit();
                }}
              />
            </div>
            <Suspense fallback={<div className="min-h-[72px]" />}>
              <CommentEditor
                key={editorKey}
                ref={picker.editor}
                lists
                initial=""
                label={t('field.description')}
                placeholder={t('create.descriptionPlaceholder')}
                className="min-h-[72px] p-1 text-sm"
                onChange={setDescription}
                onTrigger={picker.onTrigger}
                onKeyDown={(e) => picker.onKeyDown(e)}
                onUploadFile={(file) => embedProjectFile(spaceId, file)}
                onUploadingChange={setUploading}
                resolveIssueRef={(ref) => resolveIssueRef(spaceId, ref)}
              />
            </Suspense>
            <p className="text-xs text-[var(--text-secondary)]">{t('detail.descriptionHint')}</p>

            <div className="mt-2 flex items-center justify-between">
              <span className="text-xs font-medium text-[var(--text-secondary)]">{t('resource.title')}</span>
              {!addingResource && (
                <Button variant="secondary" size="xs" compact onClick={() => setAddingResource(true)}>
                  <Plus size={12} /> {t('resource.add')}
                </Button>
              )}
            </div>
            {resources.length > 0 && (
              <ul className="space-y-1">
                {resources.map((res, i) => {
                  const { kind, detail } = resourceSummary(res, t);
                  const title = resourceTitle(res);
                  return (
                    <li key={i} className="flex items-center gap-2 rounded-lg border border-[var(--border-default)] px-2.5 py-1.5 text-sm">
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          {title && <span className="truncate font-medium">{title}</span>}
                          <span className="shrink-0 text-xs text-[var(--text-secondary)]">{kind}</span>
                        </span>
                        {detail && detail !== title && <WrapPath text={detail} className="font-mono text-xs text-[var(--text-secondary)]" />}
                      </span>
                      <ModeBadge input={res} />
                      <button
                        type="button"
                        aria-label={t('action.remove')}
                        className="text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        onClick={() => setResources((list) => list.filter((_, j) => j !== i))}
                      >
                        <X size={14} />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            {addingResource && (
              <div role="group" aria-label={t('resource.add')} className="rounded-lg border border-[var(--border-default)] p-3">
                <ResourceForm
                  spaceId={spaceId}
                  onSubmit={async (input) => setResources((list) => [...list, input])}
                  onDone={() => setAddingResource(false)}
                  cancelLabel={t('resource.discard')}
                  submitLabel={t('resource.done')}
                  onDraft={(input, invalid) => setDraft({ input, invalid })}
                />
                {draft.input && <p className="mt-2 text-xs text-[var(--text-secondary)]">{t('resource.pendingHint')}</p>}
              </div>
            )}
          </div>
          <div className="relative h-0">{picker.popup}</div>
          <div className="flex shrink-0 flex-wrap items-center gap-1 border-t border-[var(--border-default)] px-5 py-2">
            <ProjectStatusPicker value={status} onChange={setStatus} />
            <ProjectPriorityPicker value={priority} onChange={setPriority} />
            <LeadPicker actors={actors} value={lead} onChange={setLead} />
            <DateChip start label={t('field.startDate')} value={startDate} onChange={setStartDate} />
            <DateChip label={t('field.dueDate')} value={dueDate} onChange={setDueDate} />
          </div>
          <div className="flex shrink-0 items-center justify-end gap-2 px-5 pb-4 pt-2">
            <FileUploadButton onSelect={attach} />
            {error ? <span className="mr-auto text-xs text-[var(--error-fg)]">{error}</span> : <span className="mr-auto" />}
            <Button variant="secondary" size="md" onClick={() => onOpenChange(false)}>
              {t('action.cancel')}
            </Button>
            <Button
              variant="cta"
              size="md"
              aria-label={t('action.create')}
              disabled={!canCreate}
              loading={busy}
              onClick={() => void submit()}
            >
              <span>{t('action.create')}</span>
              <kbd aria-hidden className="rounded border border-current/50 px-1 font-sans text-[11px] opacity-90">
                {SUBMIT_KEYS}
              </kbd>
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

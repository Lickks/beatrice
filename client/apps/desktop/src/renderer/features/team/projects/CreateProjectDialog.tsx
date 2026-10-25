/**
 * 新建项目（照 Multica 建项目对话框，版式和「新建任务」一致）：图标按钮 + 大号名称、描述，
 * 一行属性按钮（状态、优先级、负责人、起止日期），资源直接在对话框里添加（不再叠第二层弹窗）。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { Plus, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/input';

import { teamApi } from '../api';
import { DialogHeader } from '../issues/DialogHeader';
import { DateChip } from '../issues/pickers';
import { MiddleTruncate } from './controls';
import { LeadPicker, ProjectIconPicker, ProjectPriorityPicker, ProjectStatusPicker } from './pickers';
import { type Actor, type ProjectPriority, type ProjectStatus, type ResourceInput, type TeamProject, parseLeadKey } from './model';
import { ModeBadge, ResourceForm, resourceSummary } from './ResourceDialog';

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
  const [status, setStatus] = useState<ProjectStatus>('planned');
  const [priority, setPriority] = useState<ProjectPriority>('none');
  const [lead, setLead] = useState('');
  const [startDate, setStartDate] = useState<string | null>(null);
  const [dueDate, setDueDate] = useState<string | null>(null);
  const [resources, setResources] = useState<ResourceInput[]>([]);
  const [addingResource, setAddingResource] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setTitle('');
    setIcon('');
    setDescription('');
    setStatus('planned');
    setPriority('none');
    setLead('');
    setStartDate(null);
    setDueDate(null);
    setResources([]);
    setAddingResource(false);
    setError('');
  }, [open]);

  const submit = async () => {
    if (!title.trim() || busy) return;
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
        resources,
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
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-fit max-h-[85vh] w-[640px] max-w-[calc(100vw-32px)] flex-col"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <DialogHeader title={t('page.new')} />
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
            <Textarea
              value={description}
              onChange={setDescription}
              rows={3}
              aria-label={t('field.description')}
              placeholder={t('create.descriptionPlaceholder')}
            />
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
                  return (
                    <li key={i} className="flex items-center gap-2 rounded-lg border border-[var(--border-default)] px-2.5 py-1.5 text-sm">
                      <span className="shrink-0 text-xs text-[var(--text-secondary)]">{kind}</span>
                      <MiddleTruncate text={detail} className="flex-1 font-mono text-xs" />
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
                />
              </div>
            )}
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1 border-t border-[var(--border-default)] px-5 py-2">
            <ProjectStatusPicker value={status} onChange={setStatus} />
            <ProjectPriorityPicker value={priority} onChange={setPriority} />
            <LeadPicker actors={actors} value={lead} onChange={setLead} />
            <DateChip start label={t('field.startDate')} value={startDate} onChange={setStartDate} />
            <DateChip label={t('field.dueDate')} value={dueDate} onChange={setDueDate} />
          </div>
          <div className="flex shrink-0 items-center justify-end gap-2 px-5 pb-4 pt-2">
            {error && <span className="mr-auto text-xs text-[var(--error-fg)]">{error}</span>}
            <Button variant="secondary" size="sm" onClick={() => onOpenChange(false)}>
              {t('action.cancel')}
            </Button>
            <Button variant="cta" size="sm" disabled={!title.trim() || busy} loading={busy} onClick={() => void submit()}>
              {t('action.create')}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

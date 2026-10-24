/**
 * 新建项目：名称、图标、描述、状态、优先级、负责人、起止日期，可同时加资源（照 Multica 建项目对话框）。
 */
import { Plus, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';

import { teamApi } from '../api';
import { DateInput, Field, LeadSelect, PrioritySelect, ProjectDialog, StatusSelect } from './controls';
import { type Actor, type ResourceInput, type TeamProject, parseLeadKey } from './model';
import { ModeBadge, ResourceDialog, resourceSummary } from './ResourceDialog';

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
  const [status, setStatus] = useState('planned');
  const [priority, setPriority] = useState('none');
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
    setError('');
  }, [open]);

  const submit = async () => {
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
    <>
      <ProjectDialog
        open={open}
        onOpenChange={onOpenChange}
        title={t('page.new')}
        width={560}
        footer={
          <>
            <Button variant="secondary" size="sm" onClick={() => onOpenChange(false)}>
              {t('action.cancel')}
            </Button>
            <Button variant="primary" size="sm" disabled={!title.trim() || busy} loading={busy} onClick={() => void submit()}>
              {t('action.create')}
            </Button>
          </>
        }
      >
        <div className="flex gap-2">
          <div className="w-16">
            <Field label={t('field.icon')}>
              <Input value={icon} onChange={setIcon} size="md" placeholder="📁" ariaLabel={t('field.icon')} />
            </Field>
          </div>
          <div className="min-w-0 flex-1">
            <Field label={t('field.title')}>
              <Input value={title} onChange={setTitle} size="md" ariaLabel={t('field.title')} autoFocus />
            </Field>
          </div>
        </div>
        <Field label={t('field.description')} hint={t('detail.descriptionHint')}>
          <Textarea value={description} onChange={setDescription} rows={3} aria-label={t('field.description')} />
        </Field>
        <div className="grid grid-cols-2 gap-x-3">
          <Field label={t('field.status')}>
            <StatusSelect value={status} onChange={setStatus} />
          </Field>
          <Field label={t('field.priority')}>
            <PrioritySelect value={priority} onChange={setPriority} />
          </Field>
          <Field label={t('field.lead')}>
            <LeadSelect actors={actors} value={lead} onChange={setLead} />
          </Field>
          <div />
          <Field label={t('field.startDate')}>
            <DateInput value={startDate} onChange={setStartDate} ariaLabel={t('field.startDate')} />
          </Field>
          <Field label={t('field.dueDate')}>
            <DateInput value={dueDate} onChange={setDueDate} ariaLabel={t('field.dueDate')} />
          </Field>
        </div>

        <div className="mb-1 flex items-center justify-between">
          <span className="text-xs text-muted-foreground">{t('resource.title')}</span>
          <Button variant="secondary" size="xs" compact onClick={() => setAddingResource(true)}>
            <Plus size={12} /> {t('resource.add')}
          </Button>
        </div>
        <ul className="space-y-1">
          {resources.map((res, i) => {
            const { kind, detail } = resourceSummary(res, t);
            return (
              <li key={i} className="flex items-center gap-2 rounded-md border border-[var(--border-default)] px-2 py-1 text-sm">
                <span className="shrink-0 text-xs text-muted-foreground">{kind}</span>
                <span className="min-w-0 flex-1 truncate">{detail}</span>
                <ModeBadge input={res} />
                <button
                  type="button"
                  aria-label={t('action.remove')}
                  className="text-muted-foreground hover:text-[var(--text-primary)]"
                  onClick={() => setResources((list) => list.filter((_, j) => j !== i))}
                >
                  <X size={14} />
                </button>
              </li>
            );
          })}
        </ul>
        {error && <p className="mt-2 text-sm text-[var(--error-fg)]">{error}</p>}
      </ProjectDialog>
      <ResourceDialog
        open={addingResource}
        onOpenChange={setAddingResource}
        spaceId={spaceId}
        onSubmit={async (input) => setResources((list) => [...list, input])}
      />
    </>
  );
}

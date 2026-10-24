/**
 * 新建 / 编辑自动化（照 Multica autopilot-dialog）：名称、Runbook、执行者（数字员工 / 小队）、关联项目、输出模式、
 * 任务标题模板（创建任务模式）、订阅者；新建时再选触发方式（时间表 / Webhook）。触发器的后续增删改在详情页。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input, Textarea } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';

import { teamApi } from '../api';
import type { SpaceMember } from '../spaces/useSpace';
import type { TeamEmployeeLite } from '../squads/squadData';
import {
  autopilotErrorText,
  autopilotPath,
  autopilotsPath,
  localTimezone,
  rememberTokens,
  type Autopilot,
  type ExecutionMode,
  type TemplateId,
} from './autopilotData';
import { ScheduleEditor, type ScheduleValue } from './ScheduleEditor';

export interface PickerData {
  employees: TeamEmployeeLite[];
  squads: { id: string; name: string }[];
  projects: { id: string; title: string }[];
  members: SpaceMember[];
}

/** 执行者、项目、成员目录；收到 reset 之外不需要实时。 */
export function usePickerData(spaceId: string, employees: TeamEmployeeLite[], members: SpaceMember[]): PickerData {
  const [squads, setSquads] = useState<PickerData['squads']>([]);
  const [projects, setProjects] = useState<PickerData['projects']>([]);
  useEffect(() => {
    const base = `/team/v1/spaces/${encodeURIComponent(spaceId)}`;
    teamApi.get<PickerData['squads']>(`${base}/squads`).then((r) => setSquads(Array.isArray(r) ? r : [])).catch(() => setSquads([]));
    teamApi.get<PickerData['projects']>(`${base}/projects`).then((r) => setProjects(Array.isArray(r) ? r : [])).catch(() => setProjects([]));
  }, [spaceId]);
  return { employees, squads, projects, members: members.filter((m) => m.kind !== 'ai') };
}

type TriggerKind = 'schedule' | 'webhook';
const selectCls = 'h-9 w-full rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 text-13';

export function AutopilotDialog({
  open,
  onOpenChange,
  spaceId,
  data,
  editing,
  template,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceId: string;
  data: PickerData;
  /** 给了就是编辑 */
  editing?: Autopilot | null;
  template?: { id: TemplateId; cron: string } | null;
  onSaved: (autopilot: Autopilot) => void;
}) {
  const { t } = useTranslation('teamAutopilots');
  const [title, setTitle] = useState('');
  const [runbook, setRunbook] = useState('');
  const [assignee, setAssignee] = useState('');
  const [projectId, setProjectId] = useState('');
  const [mode, setMode] = useState<ExecutionMode>('create_issue');
  const [titleTemplate, setTitleTemplate] = useState('');
  const [subscribers, setSubscribers] = useState<string[]>([]);
  const [kind, setKind] = useState<TriggerKind>('schedule');
  const [schedule, setSchedule] = useState<ScheduleValue>({ cron: '0 9 * * *', timezone: localTimezone() });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setError('');
    if (editing) {
      setTitle(editing.title);
      setRunbook(editing.description);
      setAssignee(`${editing.assignee_type}:${editing.assignee_id}`);
      setProjectId(editing.project_id ?? '');
      setMode(editing.execution_mode);
      setTitleTemplate(editing.issue_title_template ?? '');
      setSubscribers(editing.subscribers.map((s) => s.user_id));
      return;
    }
    setTitle(template ? t(`templates.${template.id}.title`) : '');
    setRunbook(template ? t(`templates.${template.id}.prompt`) : '');
    setAssignee('');
    setProjectId('');
    setMode('create_issue');
    setTitleTemplate('');
    setSubscribers([]);
    setKind('schedule');
    setSchedule({ cron: template?.cron ?? '0 9 * * *', timezone: localTimezone() });
  }, [open, editing, template, t]);

  const invocable = data.employees.filter((e) => e.can_invoke !== false);
  const canSubmit = !busy && title.trim() !== '' && assignee !== '' && (editing || kind === 'webhook' || schedule.cron.trim());

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    const [assigneeType, assigneeId] = assignee.split(':');
    const body: Record<string, unknown> = {
      title: title.trim(), description: runbook, assignee_type: assigneeType, assignee_id: assigneeId,
      project_id: projectId || null, execution_mode: mode, issue_title_template: titleTemplate,
      subscriber_ids: subscribers,
    };
    setBusy(true);
    setError('');
    try {
      let saved: Autopilot;
      if (editing) {
        saved = await teamApi.patch<Autopilot>(autopilotPath(editing.id), body);
      } else {
        body.triggers = [kind === 'schedule'
          ? { kind, cron_expression: schedule.cron.trim(), timezone: schedule.timezone.trim() }
          : { kind }];
        saved = await teamApi.post<Autopilot>(autopilotsPath(spaceId), body);
        rememberTokens(saved.triggers);
      }
      onOpenChange(false);
      onSaved(saved);
    } catch (e) {
      setError(autopilotErrorText(t, e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-fit max-h-[calc(100vh-48px)] w-[640px] max-w-[calc(100vw-32px)] flex-col p-5"
          style={WINDOW_NO_DRAG_STYLE}
        >
          <Dialog.Title className="text-lg font-medium">{editing ? t('dialog.editTitle') : t('dialog.createTitle')}</Dialog.Title>
          <Dialog.Description className="mt-1 text-13 text-muted-foreground">{t('dialog.subtitle')}</Dialog.Description>
          <form className="mt-4 flex min-h-0 flex-col gap-4 overflow-auto pr-1" onSubmit={submit}>
            <FormField label={t('dialog.name')}>
              {(control) => (
                <Input {...control} autoFocus value={title} maxLength={256} placeholder={t('dialog.namePlaceholder')}
                  onChange={setTitle} />
              )}
            </FormField>
            <FormField label={t('dialog.runbook')} hint={t('dialog.runbookHint')}>
              {(control) => (
                <Textarea {...control} rows={8} value={runbook} placeholder={t('dialog.runbookPlaceholder')}
                  onChange={setRunbook} />
              )}
            </FormField>
            <div className="grid grid-cols-2 gap-3">
              <FormField label={t('dialog.assignee')}>
                {(control) => (
                  <select id={control.id} aria-describedby={control['aria-describedby']} className={selectCls}
                    value={assignee} onChange={(e) => setAssignee(e.target.value)}>
                    <option value="">{t('dialog.assigneePlaceholder')}</option>
                    {invocable.length > 0 && (
                      <optgroup label={t('dialog.employees')}>
                        {invocable.map((e) => <option key={e.id} value={`employee:${e.id}`}>{e.name}</option>)}
                      </optgroup>
                    )}
                    {data.squads.length > 0 && (
                      <optgroup label={t('dialog.squads')}>
                        {data.squads.map((s) => <option key={s.id} value={`squad:${s.id}`}>{s.name}</option>)}
                      </optgroup>
                    )}
                  </select>
                )}
              </FormField>
              <FormField label={t('dialog.project')}>
                {(control) => (
                  <select id={control.id} aria-describedby={control['aria-describedby']} className={selectCls}
                    value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                    <option value="">{t('dialog.noProject')}</option>
                    {data.projects.map((p) => <option key={p.id} value={p.id}>{p.title}</option>)}
                  </select>
                )}
              </FormField>
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="text-13 font-medium">{t('dialog.outputMode')}</span>
              <SegmentedControl aria-label={t('dialog.outputMode')} value={mode} onValueChange={setMode}
                className="self-start" options={[
                  { value: 'create_issue', label: t('mode.create_issue') },
                  { value: 'run_only', label: t('mode.run_only') },
                ]} />
              <span className="text-12 text-muted-foreground">{t(`dialog.modeHint.${mode}`)}</span>
            </div>
            {mode === 'create_issue' && (
              <FormField label={t('dialog.titleTemplate')} hint={t('dialog.titleTemplateHint')}>
                {(control) => (
                  <Input {...control} value={titleTemplate} maxLength={256} placeholder={t('dialog.titleTemplatePlaceholder')}
                    onChange={setTitleTemplate} />
                )}
              </FormField>
            )}
            <fieldset className="flex flex-col gap-1.5">
              <legend className="mb-1 text-13 font-medium">{t('dialog.subscribers')}</legend>
              <span className="text-12 text-muted-foreground">{t('dialog.subscribersHint')}</span>
              <div className="flex max-h-28 flex-wrap gap-x-4 gap-y-1 overflow-auto">
                {data.members.map((m) => (
                  <label key={m.user_id} className="flex items-center gap-1.5 text-13">
                    <input type="checkbox" checked={subscribers.includes(m.user_id)}
                      onChange={(e) => setSubscribers((cur) => e.target.checked
                        ? [...cur, m.user_id] : cur.filter((x) => x !== m.user_id))} />
                    {m.display_name || m.username}
                  </label>
                ))}
              </div>
            </fieldset>
            {!editing && (
              <div className="flex flex-col gap-2">
                <span className="text-13 font-medium">{t('dialog.trigger')}</span>
                <SegmentedControl aria-label={t('dialog.trigger')} value={kind} onValueChange={setKind}
                  className="self-start" options={[
                    { value: 'schedule', label: t('triggerKind.schedule') },
                    { value: 'webhook', label: t('triggerKind.webhook') },
                  ]} />
                {kind === 'schedule'
                  ? <ScheduleEditor spaceId={spaceId} value={schedule} onChange={setSchedule} />
                  : <p className="text-12 text-muted-foreground">{t('dialog.webhookHint')}</p>}
              </div>
            )}
            {error && <p className="text-13 text-[var(--error-fg)]" role="alert">{error}</p>}
            <div className="flex items-center justify-end gap-2">
              {!editing && <span className="mr-auto text-12 text-muted-foreground">{t('dialog.autoRunHint')}</span>}
              <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>{t('common.cancel')}</Button>
              <Button type="submit" variant="primary" disabled={!canSubmit} loading={busy}>
                {editing ? t('common.save') : t('dialog.create')}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

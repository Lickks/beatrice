/**
 * 自动化详情的「触发器」区（照 Multica trigger-row / webhook-url-field / webhook-event-filter-section）：
 * 时间表行显示描述、时区、下次运行，可启停、编辑、删除；Webhook 行显示遮挡的 URL（显示 / 复制 / 重新生成）、
 * 事件过滤、签名密钥。控制面只存 token 哈希，完整 URL 只在创建 / 重新生成后的这次打开里能看到。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { Copy, Eye, EyeOff, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';

import { teamApi } from '../api';
import {
  autopilotErrorText,
  autopilotPath,
  describeCron,
  formatDateTime,
  knownToken,
  localTimezone,
  rememberTokens,
  useControlPlaneUrl,
  WEBHOOK_PATH,
  type Autopilot,
  type AutopilotTrigger,
  type EventFilter,
} from './autopilotData';
import { ScheduleEditor, type ScheduleValue } from './ScheduleEditor';

const iconBtn = 'rounded p-1 text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-40';

export function WebhookUrlField({ trigger, canWrite, onRotate }: {
  trigger: AutopilotTrigger;
  canWrite: boolean;
  onRotate: () => void;
}) {
  const { t } = useTranslation('teamAutopilots');
  const base = useControlPlaneUrl();
  const [shown, setShown] = useState(false);
  const token = knownToken(trigger.id);
  const full = token ? `${base}${WEBHOOK_PATH}${token}` : '';
  const masked = `${base}${WEBHOOK_PATH}awt_••••${trigger.webhook_token_hint ?? ''}`;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(full);
      toast.success(t('webhook.copied'));
    } catch {
      toast.error(t('webhook.copyFailed'));
    }
  };
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 py-1">
        <button type="button" disabled={!token} onClick={() => setShown((v) => !v)} aria-label={t('webhook.url')}
          className="min-w-0 flex-1 truncate text-left font-mono text-12">
          {shown && token ? full : masked}
        </button>
        <button type="button" className={iconBtn} disabled={!token} onClick={() => setShown((v) => !v)}
          aria-label={shown ? t('webhook.hide') : t('webhook.show')}>
          {shown ? <EyeOff size={14} /> : <Eye size={14} />}
        </button>
        <button type="button" className={iconBtn} disabled={!token} onClick={() => void copy()} aria-label={t('webhook.copy')}>
          <Copy size={14} />
        </button>
        {canWrite && (
          <button type="button" className={iconBtn} onClick={onRotate} aria-label={t('webhook.rotate')}>
            <RefreshCw size={14} />
          </button>
        )}
      </div>
      {!token && <p className="text-11 text-muted-foreground">{t('webhook.onlyOnce')}</p>}
    </div>
  );
}

function EventFilters({ value, disabled, onSave }: {
  value: EventFilter[];
  disabled: boolean;
  onSave: (filters: EventFilter[]) => Promise<boolean>;
}) {
  const { t } = useTranslation('teamAutopilots');
  const toRows = (v: EventFilter[]) => v.map((f) => ({ event: f.event, actions: (f.actions ?? []).join(', ') }));
  const [rows, setRows] = useState(() => toRows(value));
  const dirty = JSON.stringify(rows) !== JSON.stringify(toRows(value));
  const save = () => onSave(rows.filter((r) => r.event.trim()).map((r) => {
    const actions = r.actions.split(',').map((a) => a.trim()).filter(Boolean);
    return { event: r.event.trim(), ...(actions.length ? { actions } : {}) };
  }));
  return (
    <div className="flex flex-col gap-1.5">
      <div className="text-12 font-medium text-muted-foreground">{t('webhook.filters')}</div>
      <p className="text-11 text-muted-foreground">{t('webhook.filtersHint')}</p>
      {rows.map((r, i) => (
        <div key={i} className="flex items-center gap-2">
          <Input size="sm" className="min-w-0 flex-1" value={r.event} disabled={disabled} aria-label={t('webhook.filterEvent')}
            placeholder="workflow_run" onChange={(event) => setRows(rows.map((x, j) => (j === i ? { ...x, event } : x)))} />
          <Input size="sm" className="min-w-0 flex-1" value={r.actions} disabled={disabled} aria-label={t('webhook.filterActions')}
            placeholder="completed, failed" onChange={(actions) => setRows(rows.map((x, j) => (j === i ? { ...x, actions } : x)))} />
          {!disabled && (
            <button type="button" className={iconBtn} aria-label={t('webhook.removeFilter')}
              onClick={() => setRows(rows.filter((_, j) => j !== i))}>
              <Trash2 size={14} />
            </button>
          )}
        </div>
      ))}
      {!disabled && (
        <div className="flex gap-2">
          <Button size="xs" variant="secondary" onClick={() => setRows([...rows, { event: '', actions: '' }])}>
            <Plus size={12} className="mr-1" />{t('webhook.addFilter')}
          </Button>
          {dirty && <Button size="xs" variant="primary" onClick={() => void save()}>{t('common.save')}</Button>}
        </div>
      )}
    </div>
  );
}

function SigningSecret({ trigger, disabled, onSave }: {
  trigger: AutopilotTrigger;
  disabled: boolean;
  onSave: (secret: string) => Promise<boolean>;
}) {
  const { t } = useTranslation('teamAutopilots');
  const [draft, setDraft] = useState('');
  return (
    <div className="flex flex-col gap-1.5">
      <div className="text-12 font-medium text-muted-foreground">{t('webhook.secret')}</div>
      <p className="text-11 text-muted-foreground">
        {trigger.has_signing_secret ? t('webhook.secretSet', { hint: trigger.signing_secret_hint }) : t('webhook.secretNone')}
      </p>
      {!disabled && (
        <div className="flex items-center gap-2">
          <Input size="sm" secret className="min-w-0 flex-1" value={draft} aria-label={t('webhook.secret')}
            placeholder={t('webhook.secretPlaceholder')} onChange={setDraft} />
          <Button size="xs" variant="primary" disabled={draft.length < 16}
            onClick={() => void onSave(draft).then((ok) => ok && setDraft(''))}>{t('common.save')}</Button>
          {trigger.has_signing_secret && (
            <Button size="xs" variant="secondary" onClick={() => void onSave('')}>{t('webhook.secretClear')}</Button>
          )}
        </div>
      )}
    </div>
  );
}

function ScheduleDialog({ open, onOpenChange, spaceId, initial, onSubmit }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceId: string;
  initial: ScheduleValue;
  onSubmit: (value: ScheduleValue) => Promise<boolean>;
}) {
  const { t } = useTranslation('teamAutopilots');
  const [value, setValue] = useState(initial);
  const [busy, setBusy] = useState(false);
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content className="modal-panel fixed inset-0 z-[10000] m-auto h-fit w-[560px] max-w-[calc(100vw-32px)] p-5"
          style={WINDOW_NO_DRAG_STYLE}>
          <Dialog.Title className="mb-3 text-lg font-medium">{t('triggers.scheduleDialog')}</Dialog.Title>
          <ScheduleEditor spaceId={spaceId} value={value} onChange={setValue} />
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="secondary" onClick={() => onOpenChange(false)}>{t('common.cancel')}</Button>
            <Button variant="primary" loading={busy} disabled={!value.cron.trim()} onClick={() => {
              setBusy(true);
              void onSubmit(value).then((ok) => ok && onOpenChange(false)).finally(() => setBusy(false));
            }}>{t('common.save')}</Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function TriggersSection({ autopilot, spaceId, onChanged }: {
  autopilot: Autopilot;
  spaceId: string;
  onChanged: () => void;
}) {
  const { t, i18n } = useTranslation('teamAutopilots');
  const { confirm } = useConfirmDialog();
  const [scheduleFor, setScheduleFor] = useState<AutopilotTrigger | 'new' | null>(null);
  const canWrite = Boolean(autopilot.can_write) && autopilot.status !== 'archived';
  const base = `${autopilotPath(autopilot.id)}/triggers`;

  const act = async (fn: () => Promise<unknown>, success?: string) => {
    try {
      const out = await fn();
      if (out && typeof out === 'object' && 'webhook_token' in out) rememberTokens([out as AutopilotTrigger]);
      if (success) toast.success(success);
      onChanged();
      return true;
    } catch (error) {
      toast.error(autopilotErrorText(t, error));
      return false;
    }
  };

  const rotate = async (tr: AutopilotTrigger) => {
    if (!(await confirm({
      title: t('webhook.rotateTitle'), description: t('webhook.rotateDescription'),
      confirmText: t('webhook.rotateConfirm'), confirmVariant: 'destructive',
    }))) return;
    await act(() => teamApi.post(`${base}/${tr.id}/rotate-webhook-token`), t('webhook.rotated'));
  };
  const remove = async (tr: AutopilotTrigger) => {
    if (!(await confirm({
      title: t('triggers.deleteTitle'), description: t('triggers.deleteDescription'),
      confirmText: t('triggers.deleteConfirm'), confirmVariant: 'destructive',
    }))) return;
    await act(() => teamApi.del(`${base}/${tr.id}`), t('triggers.deleted'));
  };

  const editing = scheduleFor && scheduleFor !== 'new' ? scheduleFor : null;
  return (
    <section aria-label={t('detail.triggers')} className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <h2 className="flex-1 text-13 font-medium">{t('detail.triggers')}</h2>
        {canWrite && (
          <>
            <Button size="xs" variant="secondary" onClick={() => setScheduleFor('new')}>
              <Plus size={12} className="mr-1" />{t('triggers.addSchedule')}
            </Button>
            <Button size="xs" variant="secondary" onClick={() => void act(() => teamApi.post(base, { kind: 'webhook' }),
              t('triggers.webhookAdded'))}>
              <Plus size={12} className="mr-1" />{t('triggers.addWebhook')}
            </Button>
          </>
        )}
      </div>
      {autopilot.triggers.length === 0 && <p className="text-12 text-muted-foreground">{t('triggers.empty')}</p>}
      {autopilot.triggers.map((tr) => (
        <div key={tr.id} role="group" aria-label={t(`triggerKind.${tr.kind}`)}
          className="flex flex-col gap-3 rounded-lg border border-[var(--border-default)] p-3">
          <div className="flex items-center gap-2 text-13">
            <span className="rounded bg-[var(--surface-chip)] px-1.5 text-11">{t(`triggerKind.${tr.kind}`)}</span>
            {tr.kind === 'schedule' ? (
              <span className="min-w-0 flex-1 truncate">
                {describeCron(t, tr.cron_expression)}
                <span className="ml-2 font-mono text-12 text-muted-foreground">{tr.cron_expression}</span>
                <span className="ml-2 text-12 text-muted-foreground">{tr.timezone}</span>
              </span>
            ) : <span className="flex-1" />}
            {!tr.enabled && <span className="text-11 text-muted-foreground">{t('triggers.disabled')}</span>}
            <Switch checked={tr.enabled} disabled={!canWrite} aria-label={t('triggers.enabled')}
              onCheckedChange={(enabled: boolean) => void act(() => teamApi.patch(`${base}/${tr.id}`, { enabled }))} />
            {canWrite && tr.kind === 'schedule' && (
              <Button size="xs" variant="secondary" tone="quiet" onClick={() => setScheduleFor(tr)}>{t('triggers.edit')}</Button>
            )}
            {canWrite && (
              <button type="button" className={iconBtn} aria-label={t('triggers.delete')} onClick={() => void remove(tr)}>
                <Trash2 size={14} />
              </button>
            )}
          </div>
          {tr.kind === 'schedule' && tr.next_run_at && (
            <p className="text-12 text-muted-foreground">
              {t('triggers.next', { date: formatDateTime(tr.next_run_at, i18n.language) })}
            </p>
          )}
          {tr.kind === 'webhook' && (
            <>
              <WebhookUrlField trigger={tr} canWrite={canWrite} onRotate={() => void rotate(tr)} />
              <EventFilters value={tr.event_filters} disabled={!canWrite}
                onSave={(event_filters) => act(() => teamApi.patch(`${base}/${tr.id}`, { event_filters }), t('webhook.filtersSaved'))} />
              <SigningSecret trigger={tr} disabled={!canWrite}
                onSave={(signing_secret) => act(() => teamApi.put(`${base}/${tr.id}/signing-secret`, { signing_secret }),
                  t('webhook.secretSaved'))} />
            </>
          )}
        </div>
      ))}
      {scheduleFor && (
        <ScheduleDialog open onOpenChange={(open) => !open && setScheduleFor(null)} spaceId={spaceId}
          initial={{ cron: editing?.cron_expression ?? '0 9 * * *', timezone: editing?.timezone ?? localTimezone() }}
          onSubmit={(v) => act(() => (editing
            ? teamApi.patch(`${base}/${editing.id}`, { cron_expression: v.cron.trim(), timezone: v.timezone.trim() })
            : teamApi.post(base, { kind: 'schedule', cron_expression: v.cron.trim(), timezone: v.timezone.trim() })),
          t('triggers.saved'))} />
      )}
    </section>
  );
}

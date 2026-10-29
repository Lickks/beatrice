/**
 * 新建唤醒（照 Multica wakeup-create）：当 [条件] 唤醒 [数字员工]、指令、触发次数、最多等待 N 天、超时后怎么办。
 * 选择映射成与数字员工登记时同样的配置（model.ts buildWakeupInput）。
 * 任务侧栏里是挂在「+」旁边的侧边浮层（Ctrl/⌘+Enter 创建），不盖住任务；表单本体 WakeupCreateForm 也给空间清单的新建用。
 */
import { Plus } from 'lucide-react';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tip } from '@/components/ui/tooltip';
import { toast } from '@/lib/toast';

import { decodeTeamError, teamApi } from '../api';
import { useIssueCatalog } from '../issues/catalog';
import { teamTimezone } from '../timezone';
import {
  buildWakeupInput,
  emptyDraft,
  EVENT_TYPES,
  eventLabel,
  isEventCondition,
  MAX_FIRES,
  WAIT_DAYS,
  wakeupsPath,
  type DraftCondition,
  type WakeupDraft,
} from './model';

const SELECT = 'h-8 w-full rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 text-13';

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="grid grid-cols-[88px_minmax(0,1fr)] items-center gap-2 text-13">
      <span className="text-[var(--text-secondary)]">{label}</span>
      <div className="flex min-w-0 flex-wrap items-center gap-2">{children}</div>
    </label>
  );
}

export function WakeupCreateForm({
  issueId,
  defaultEmployeeId = '',
  onCreated,
  onClose,
}: {
  issueId: string;
  /** 默认唤醒谁：任务的数字员工负责人 */
  defaultEmployeeId?: string;
  onCreated?: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation('teamWakeups');
  const catalog = useIssueCatalog();
  const timezone = teamTimezone();
  const [draft, setDraft] = useState<WakeupDraft>(() => emptyDraft(defaultEmployeeId, timezone));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (patch: Partial<WakeupDraft>) => setDraft((d) => ({ ...d, ...patch }));
  const employees = catalog.employees.filter((e) => !e.archived_at && e.can_invoke !== false);
  const agentName = employees.find((e) => e.id === draft.employeeId)?.name || t('create.the_agent');

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const built = buildWakeupInput(draft);
    if ('error' in built) {
      setError(t(`create.${built.error}`));
      return;
    }
    setBusy(true);
    setError('');
    try {
      await teamApi.post(wakeupsPath(issueId), built.input);
      onClose();
      onCreated?.();
    } catch (e) {
      const err = decodeTeamError(e);
      setError(err.code === 'wakeup_capacity_exceeded' ? t('create.capacity_error') : err.message || t('create.error'));
    } finally {
      setBusy(false);
    }
  };

  const replyValue = draft.replyActor ? `${draft.replyActor.type}:${draft.replyActor.id}` : '';

  return (
    <div className="flex flex-col gap-3">
      <p className="text-13 font-medium">{t('create.title')}</p>
      <form
        className="flex flex-col gap-3"
        onSubmit={submit}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault();
            e.currentTarget.requestSubmit();
          }
        }}
      >
        <Row label={t('create.when')}>
          <select
            aria-label={t('create.when')}
            className={SELECT}
            value={draft.condition ?? ''}
            onChange={(e) => set({ condition: (e.target.value || null) as DraftCondition | null })}
          >
            <option value="">{t('create.choose_condition')}</option>
            <optgroup label={t('create.group_time')}>
              <option value="at">{t('create.cond_at')}</option>
              <option value="recurring">{t('create.cond_recurring')}</option>
            </optgroup>
            <optgroup label={t('create.group_collaboration')}>
              <option value="reply">{t('create.cond_reply')}</option>
            </optgroup>
            <optgroup label={t('create.group_runs')}>
              <option value="run_end">{t('create.cond_run_end')}</option>
            </optgroup>
            <option value="custom">{t('create.cond_custom')}</option>
          </select>
        </Row>

        {draft.condition === 'at' && (
          <Row label={t('create.time')}>
            <select
              aria-label={t('create.time')}
              className={SELECT}
              value={draft.atPreset}
              onChange={(e) => set({ atPreset: e.target.value as WakeupDraft['atPreset'] })}
            >
              <option value="10m">{t('create.at_10m')}</option>
              <option value="1h">{t('create.at_1h')}</option>
              <option value="tomorrow">{t('create.at_tomorrow')}</option>
              <option value="custom">{t('create.at_custom')}</option>
            </select>
            {draft.atPreset === 'custom' && (
              <input
                type="datetime-local"
                aria-label={t('create.at_custom')}
                className={SELECT}
                value={draft.atCustom}
                onChange={(e) => set({ atCustom: e.target.value })}
              />
            )}
          </Row>
        )}

        {draft.condition === 'recurring' && (
          <>
            <Row label={t('create.frequency')}>
              <select
                aria-label={t('create.frequency')}
                className={SELECT}
                value={draft.recurrence}
                onChange={(e) => set({ recurrence: e.target.value as WakeupDraft['recurrence'] })}
              >
                <option value="hourly">{t('create.hourly')}</option>
                <option value="daily">{t('create.daily')}</option>
                <option value="weekdays">{t('create.weekdays')}</option>
              </select>
            </Row>
            <Row label={t('create.until')}>
              <input
                type="date"
                aria-label={t('create.until')}
                className={SELECT}
                value={draft.until}
                onChange={(e) => set({ until: e.target.value })}
              />
            </Row>
          </>
        )}

        {draft.condition === 'reply' && (
          <Row label={t('create.from')}>
            <select
              aria-label={t('create.from')}
              className={SELECT}
              value={replyValue}
              onChange={(e) => {
                const [type, id] = e.target.value.split(':');
                set({ replyActor: id ? { type: type as 'member' | 'employee', id } : null });
              }}
            >
              <option value="">{t('create.anyone')}</option>
              <optgroup label={t('create.members')}>
                {catalog.members.map((m) => (
                  <option key={m.user_id} value={`member:${m.user_id}`}>
                    {m.display_name || m.username}
                  </option>
                ))}
              </optgroup>
              <optgroup label={t('create.agents')}>
                {catalog.employees
                  .filter((e) => !e.archived_at)
                  .map((e) => (
                    <option key={e.id} value={`employee:${e.id}`}>
                      {e.name}
                    </option>
                  ))}
              </optgroup>
            </select>
          </Row>
        )}

        {draft.condition === 'run_end' && (
          <Row label={t('create.whose_run')}>
            <select
              aria-label={t('create.whose_run')}
              className={SELECT}
              value={draft.runEmployeeId}
              onChange={(e) => set({ runEmployeeId: e.target.value })}
            >
              <option value="">{t('create.any_agent')}</option>
              {catalog.employees
                .filter((e) => !e.archived_at)
                .map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name}
                  </option>
                ))}
            </select>
          </Row>
        )}

        {draft.condition === 'custom' && (
          <fieldset className="grid max-h-40 grid-cols-2 gap-1 overflow-y-auto rounded-lg border border-[var(--border-default)] p-2 text-12">
            <legend className="px-1 text-[var(--text-secondary)]">
              {t('create.events_selected', { count: draft.events.length })}
            </legend>
            {EVENT_TYPES.map((ev) => (
              <label
                key={ev}
                className="flex cursor-pointer items-center gap-1.5 rounded px-1 py-0.5 hover:bg-[var(--surface-hover)]"
                title={eventLabel(t, ev)}
              >
                <input
                  type="checkbox"
                  checked={draft.events.includes(ev)}
                  onChange={(e) =>
                    set({
                      events: e.target.checked
                        ? [...draft.events, ev]
                        : draft.events.filter((x) => x !== ev),
                    })
                  }
                />
                <span className="truncate">{eventLabel(t, ev)}</span>
              </label>
            ))}
          </fieldset>
        )}

        <Row label={t('create.wake')}>
          <select
            aria-label={t('create.wake')}
            className={SELECT}
            value={draft.employeeId}
            onChange={(e) => set({ employeeId: e.target.value })}
          >
            <option value="">{t('create.choose_agent')}</option>
            {employees.map((e) => (
              <option key={e.id} value={e.id}>
                {e.name}
              </option>
            ))}
          </select>
        </Row>

        <Textarea
          aria-label={t('instruction_title')}
          rows={4}
          value={draft.instruction}
          placeholder={t('create.instruction_placeholder')}
          onChange={(value) => set({ instruction: value })}
        />

        {isEventCondition(draft.condition) && (
          <>
            <Row label={t('create.trigger_count')}>
              <select
                aria-label={t('create.trigger_count')}
                className={SELECT}
                value={draft.mode}
                onChange={(e) => set({ mode: e.target.value as WakeupDraft['mode'] })}
              >
                <option value="once">{t('once')}</option>
                <option value="continuous">{t('continuous')}</option>
              </select>
              {draft.mode === 'continuous' && (
                <select
                  aria-label={t('create.max_fires')}
                  className={SELECT}
                  value={draft.maxFires}
                  onChange={(e) => set({ maxFires: Number(e.target.value) })}
                >
                  {MAX_FIRES.map((n) => (
                    <option key={n} value={n}>
                      {t('create.max_fires_times', { count: n })}
                    </option>
                  ))}
                </select>
              )}
            </Row>
            <Row label={t('create.max_wait')}>
              <select
                aria-label={t('create.max_wait')}
                className={SELECT}
                value={draft.waitDays}
                onChange={(e) => set({ waitDays: Number(e.target.value) })}
              >
                {WAIT_DAYS.map((n) => (
                  <option key={n} value={n}>
                    {t('create.wait_days', { count: n })}
                  </option>
                ))}
              </select>
            </Row>
            <Row label={t('create.on_timeout')}>
              <select
                aria-label={t('create.on_timeout')}
                className={SELECT}
                value={draft.onTimeout}
                onChange={(e) => set({ onTimeout: e.target.value as WakeupDraft['onTimeout'] })}
              >
                <option value="wake">{t('create.timeout_wake', { agent: agentName })}</option>
                <option value="end">{t('create.timeout_end')}</option>
              </select>
            </Row>
          </>
        )}

        <p className="text-12 text-[var(--text-tertiary)]">{t('create.on_behalf')}</p>
        {error && (
          <p className="text-13 text-[var(--error-fg)]" role="alert">
            {error}
          </p>
        )}
        <div className="flex items-center justify-end gap-2">
          <span className="mr-auto text-11 text-[var(--text-tertiary)]">
            {t('create.shortcut')}
          </span>
          <Button type="button" variant="secondary" onClick={onClose}>
            {t('create.cancel')}
          </Button>
          <Button type="submit" variant="primary" loading={busy} disabled={busy}>
            {t('create.submit')}
          </Button>
        </div>
      </form>
    </div>
  );
}

/** 任务侧栏「唤醒」标题旁的「+」：浮层从侧边弹出，表单每次打开都是空白。 */
export function WakeupCreate({
  issueId,
  defaultEmployeeId,
  onCreated,
}: {
  issueId: string;
  defaultEmployeeId?: string;
  onCreated?: () => void;
}) {
  const { t } = useTranslation('teamWakeups');
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tip text={t('create.open')}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={t('create.open')}
            className="rounded p-1 text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)]"
          >
            <Plus size={14} />
          </button>
        </PopoverTrigger>
      </Tip>
      <PopoverContent
        side="left"
        align="start"
        collisionPadding={8}
        aria-label={t('create.title')}
        className="z-[10001] max-h-[var(--radix-popover-content-available-height)] w-[420px] max-w-[calc(100vw-32px)] overflow-y-auto p-4"
      >
        <WakeupCreateForm
          issueId={issueId}
          defaultEmployeeId={defaultEmployeeId}
          onCreated={onCreated}
          onClose={() => setOpen(false)}
        />
      </PopoverContent>
    </Popover>
  );
}

/** 失败时统一的 toast 文案：权限 / 冲突给明确提示。 */
export function wakeupErrorText(t: (k: string) => string, error: unknown, fallback: string): string {
  const err = decodeTeamError(error);
  if (err.status === 403) return t('permission_error');
  if (err.status === 409) return t('conflict_error');
  return err.message || fallback;
}

export function toastWakeupError(t: (k: string) => string, error: unknown, fallback: string): void {
  toast.error(wakeupErrorText(t, error, fallback));
}

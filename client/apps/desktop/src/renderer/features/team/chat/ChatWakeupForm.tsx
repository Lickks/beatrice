import { useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { DateTimeField } from '@/components/ui/date-picker';
import { Input, Textarea } from '@/components/ui/input';
import { SelectField } from '@/components/ui/select';

import { decodeTeamError, teamApi } from '../api';
import { teamQueryClient } from '../query/client';
import type { TeamSpace } from '../useTeamSpaces';

const KINDS = [
  { value: 'time', group: 'group_time' },
  { value: 'check', group: 'group_time' },
  { value: 'issue_reply', group: 'group_collaboration' },
  { value: 'issue', group: 'group_collaboration' },
  { value: 'run', group: 'group_runs' },
  { value: 'children_done', group: 'group_runs' },
  { value: 'pull_request', group: 'group_linked' },
] as const;
type Kind = typeof KINDS[number]['value'];

const STATUSES = { in_review: 'inReview', done: 'done', ended: 'ended', blocked: 'blocked' } as const;
const PR_EVENTS = { merged: 'merged', closed: 'closed', checks_finished: 'checksFinished' } as const;

export function ChatWakeupForm({ endpoint, personalIm, onClose, onCreated }: {
  endpoint: string;
  personalIm: boolean;
  onClose(): void;
  onCreated(): void;
}) {
  const { t } = useTranslation('teamChat', { keyPrefix: 'conversationWakeups' });
  const { t: wakeup } = useTranslation('teamWakeups', { keyPrefix: 'create' });
  const [kind, setKind] = useState<Kind | ''>('');
  const [space, setSpace] = useState('');
  const [target, setTarget] = useState('');
  const [state, setState] = useState('in_review');
  const [event, setEvent] = useState('merged');
  const [nextTransition, setNextTransition] = useState(true);
  const [at, setAt] = useState('');
  const [interval, setInterval] = useState('30');
  const [instruction, setInstruction] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const condition = kind !== '' && kind !== 'time' && kind !== 'check';
  const { data: spaces = [], isError: spacesFailed } = useQuery({
    queryKey: ['solo-im-wakeup-spaces'],
    queryFn: () => teamApi.get<TeamSpace[]>('/team/v1/spaces'),
    enabled: personalIm && condition,
  }, teamQueryClient);
  const text = instruction.trim();
  const valid = kind && text && (kind !== 'time' || at)
    && (kind !== 'check' || (Number.isInteger(Number(interval)) && Number(interval) >= 10 && Number(interval) <= 10080))
    && (!condition || (target.trim() && (!personalIm || space)));

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || !valid) return;
    setBusy(true);
    setError('');
    try {
      const payload: Record<string, unknown> = personalIm
        ? { text, run_prompt: true }
        : { title: Array.from(text).slice(0, 120).join(''), instruction: text };
      if (kind === 'time') payload.at = new Date(at).toISOString();
      else {
        if (at) payload.expires_at = new Date(at).toISOString();
        if (kind === 'check') payload.interval_seconds = Number(interval) * 60;
        else {
          if (personalIm) payload.space = space;
          const id = target.trim();
          if (kind === 'run') payload.condition = { type: kind, run_id: id };
          else if (kind === 'pull_request') payload.condition = { type: kind, pull_request_id: id, event };
          else payload.condition = {
            type: kind, issue_id: id, ...(kind === 'issue' ? { state, next_transition: nextTransition } : {}),
          };
        }
      }
      await teamApi.post(endpoint, payload);
      onCreated();
    } catch (e) {
      setError(decodeTeamError(e).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="flex flex-col gap-3 text-13" onSubmit={submit} onKeyDown={(e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
        e.preventDefault();
        e.currentTarget.requestSubmit();
      }
    }}>
      <p className="font-medium">{t('new')}</p>
      <SelectField className="w-full" ariaLabel={t('condition')} placeholder={wakeup('choose_condition')}
        value={kind} onValueChange={(value) => { setKind(value); setTarget(''); setAt(''); }}
        options={KINDS.map(({ value, group }) => ({ value, group: wakeup(group), label: t(value) }))} />
      {condition && <>
        {personalIm && (
          <SelectField className="w-full" ariaLabel={t('space')} placeholder={t('selectSpace')} value={space}
            onValueChange={(value) => { setSpace(value); setTarget(''); }}
            options={spaces.map(s => ({ value: s.id, label: s.name }))} />
        )}
        {personalIm && spacesFailed && <p role="alert" className="text-[var(--error-fg)]">{t('loadSpacesFailed')}</p>}
        <label className="grid gap-1">
          {t(kind === 'run' ? 'runId' : kind === 'pull_request' ? 'pullRequestId' : 'issueNumber')}
          <Input maxLength={64} value={target} onChange={setTarget} required />
        </label>
      </>}
      {kind === 'issue' && <>
        <SelectField className="w-full" ariaLabel={t('status')} value={state} onValueChange={setState}
          options={Object.entries(STATUSES).map(([value, label]) => ({ value, label: t(label) }))} />
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={nextTransition} onChange={e => setNextTransition(e.currentTarget.checked)} />
          {t('nextTransition')}
        </label>
      </>}
      {kind === 'pull_request' && (
        <SelectField className="w-full" ariaLabel={t('event')} value={event} onValueChange={setEvent}
          options={Object.entries(PR_EVENTS).map(([value, label]) => ({ value, label: t(label) }))} />
      )}
      {kind === 'check' && <label className="grid gap-1">
        {t('interval')}
        <Input type="number" min={10} max={10080} value={interval} required onChange={setInterval} />
      </label>}
      {kind && <div className="grid gap-1">
        <span>{t(kind === 'time' ? 'reminderTime' : 'deadline')}</span>
        <DateTimeField ariaLabel={t(kind === 'time' ? 'reminderTime' : 'deadline')} value={at} onChange={setAt} />
      </div>}
      <label className="grid gap-1">{t('instruction')}
        <Textarea required maxLength={personalIm ? 3000 : 4000} value={instruction} onChange={setInstruction}
          placeholder={wakeup('instruction_placeholder')} />
      </label>
      {error && <p role="alert" className="break-words text-[var(--error-fg)]">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="secondary" onClick={onClose}>{t('cancel')}</Button>
        <Button type="submit" disabled={busy || !valid}>{t('create')}</Button>
      </div>
    </form>
  );
}

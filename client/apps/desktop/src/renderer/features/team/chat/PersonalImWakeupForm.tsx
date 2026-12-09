import { useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';

import { decodeTeamError, teamApi } from '../api';
import { teamQueryClient } from '../query/client';
import type { TeamSpace } from '../useTeamSpaces';

type Kind = 'time' | 'check' | 'issue' | 'issue_reply' | 'children_done' | 'run' | 'pull_request';

const KINDS: Kind[] = ['time', 'check', 'issue', 'issue_reply', 'children_done', 'run', 'pull_request'];

export function PersonalImWakeupForm({ endpoint, onClose, onCreated }: {
  endpoint: string;
  onClose(): void;
  onCreated(): void;
}) {
  const { t } = useTranslation('teamChat', { keyPrefix: 'personalWakeups' });
  const [kind, setKind] = useState<Kind>('time');
  const [space, setSpace] = useState('');
  const [target, setTarget] = useState('');
  const [state, setState] = useState('in_review');
  const [event, setEvent] = useState('merged');
  const [at, setAt] = useState('');
  const [interval, setInterval] = useState(30);
  const [instruction, setInstruction] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const condition = kind !== 'time' && kind !== 'check';
  const { data: spaces = [] } = useQuery({
    queryKey: ['solo-im-wakeup-spaces'],
    queryFn: () => teamApi.get<TeamSpace[]>('/team/v1/spaces'),
    enabled: condition,
  }, teamQueryClient);
  const selectClass = 'w-full rounded-md border border-[var(--border-default)] bg-[var(--chat-input-bg)] px-2 py-1.5';

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const payload: Record<string, unknown> = { text: instruction };
      if (kind === 'time') payload.at = new Date(at).toISOString();
      else {
        if (at) payload.expires_at = new Date(at).toISOString();
        if (kind === 'check') payload.interval_seconds = interval * 60;
        else {
          payload.space = space;
          if (kind === 'run') payload.condition = { type: kind, run_id: target };
          else if (kind === 'pull_request') payload.condition = { type: kind, pull_request_id: target, event };
          else payload.condition = { type: kind, issue_id: target, ...(kind === 'issue' ? { state } : {}) };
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
    <form className="space-y-2 border-t border-[var(--border-default)] p-3" onSubmit={submit}>
      <label className="block">
        {t('condition')}
        <select className={selectClass} value={kind} onChange={e => { setKind(e.target.value as Kind); setTarget(''); }}>
          {KINDS.map(item => <option key={item} value={item}>{t(item)}</option>)}
        </select>
      </label>
      {condition && <>
        <label className="block">
          {t('space')}
          <select className={selectClass} value={space} required onChange={e => setSpace(e.target.value)}>
            <option value="">{t('selectSpace')}</option>
            {spaces.map(s => <option value={s.id} key={s.id}>{s.name}</option>)}
          </select>
        </label>
        <label className="block">
          {t(kind === 'run' ? 'runId' : kind === 'pull_request' ? 'pullRequestId' : 'issueNumber')}
          <Input maxLength={64} value={target} onChange={e => setTarget(e.target.value)} required />
        </label>
      </>}
      {kind === 'issue' && <label className="block">{t('status')}
        <select className={selectClass} value={state} onChange={e => setState(e.target.value)}>
          <option value="in_review">{t('inReview')}</option><option value="done">{t('done')}</option>
          <option value="ended">{t('ended')}</option><option value="blocked">{t('blocked')}</option>
        </select>
      </label>}
      {kind === 'pull_request' && <label className="block">{t('event')}
        <select className={selectClass} value={event} onChange={e => setEvent(e.target.value)}>
          <option value="merged">{t('merged')}</option><option value="closed">{t('closed')}</option>
          <option value="checks_finished">{t('checksFinished')}</option>
        </select>
      </label>}
      {kind === 'check' && <label className="block">{t('interval')}
        <Input type="number" min={10} max={10080} value={interval} required onChange={e => setInterval(Number(e.target.value))} />
      </label>}
      <label className="block">
        {t(kind === 'time' ? 'reminderTime' : 'deadline')}
        <Input type="datetime-local" required={kind === 'time'} value={at} onChange={e => setAt(e.target.value)} />
      </label>
      <label className="block">{t('instruction')}
        <Textarea required maxLength={3000} value={instruction} onChange={e => setInstruction(e.target.value)} />
      </label>
      {error && <p role="alert" className="text-[var(--error-fg)]">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="secondary" onClick={onClose}>{t('cancel')}</Button>
        <Button type="submit" disabled={busy}>{t('create')}</Button>
      </div>
    </form>
  );
}

/**
 * 新建小队（照 Multica create-squad）：名称、描述、队长（数字员工）、头像。
 * 普通成员的队长候选只有自己能调用的数字员工，owner/admin 可选全部。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input, Textarea } from '@/components/ui/input';

import { teamApi } from '../api';
import { readAvatarFile, SquadAvatar } from './SquadAvatar';
import { squadErrorText, squadsPath, type Squad, type TeamEmployeeLite } from './squadData';

export function CreateSquadDialog({
  open,
  onOpenChange,
  spaceId,
  myId,
  leaders,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceId: string;
  myId: string;
  /** 可选的队长（已按权限过滤） */
  leaders: TeamEmployeeLite[];
  onCreated: (squad: Squad) => void;
}) {
  const { t } = useTranslation('teamSquads');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [leaderId, setLeaderId] = useState('');
  const [avatar, setAvatar] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  const reset = () => {
    setName('');
    setDescription('');
    setLeaderId('');
    setAvatar('');
    setError('');
  };

  const mine = leaders.filter((e) => e.owner_id === myId);
  const others = leaders.filter((e) => e.owner_id !== myId);
  const canSubmit = !busy && name.trim() !== '' && leaderId !== '';

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setError('');
    try {
      const squad = await teamApi.post<Squad>(squadsPath(spaceId), {
        name: name.trim(), description, leader_id: leaderId, avatar,
      });
      reset();
      onOpenChange(false);
      onCreated(squad);
    } catch (e) {
      setError(squadErrorText(t, e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={(next) => {
      if (!next) reset();
      onOpenChange(next);
    }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto h-fit w-[480px] max-w-[calc(100vw-32px)] p-5"
          style={WINDOW_NO_DRAG_STYLE}
        >
          <Dialog.Title className="text-lg font-medium">{t('create.title')}</Dialog.Title>
          <Dialog.Description className="mt-1 text-13 text-muted-foreground">{t('create.description')}</Dialog.Description>
          <form className="mt-4 flex flex-col gap-4" onSubmit={submit}>
            <div className="flex items-end gap-3">
              <button type="button" className="rounded-md" aria-label={t('create.avatar')}
                onClick={() => fileRef.current?.click()}>
                <SquadAvatar avatar={avatar} name={name || '?'} size={40} />
              </button>
              <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) void readAvatarFile(file).then(setAvatar).catch(() => setError(t('errors.avatar')));
              }} />
              <FormField label={t('create.name')} className="min-w-0 flex-1">
                {(control) => (
                  <Input {...control} autoFocus value={name} maxLength={128} placeholder={t('create.namePlaceholder')}
                    onChange={setName} />
                )}
              </FormField>
            </div>
            <FormField label={t('create.descriptionLabel')}>
              {(control) => (
                <Textarea {...control} rows={2} value={description} placeholder={t('create.descriptionPlaceholder')}
                  onChange={setDescription} />
              )}
            </FormField>
            <FormField label={t('create.leader')} hint={t('create.leaderHint')}>
              {(control) => (
                <select id={control.id} aria-describedby={control['aria-describedby']} value={leaderId} onChange={(e) => setLeaderId(e.target.value)}
                  className="h-9 w-full rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 text-13">
                  <option value="">{leaders.length ? t('create.leaderPlaceholder') : t('create.noEmployees')}</option>
                  {mine.length > 0 && (
                    <optgroup label={t('create.myEmployees')}>
                      {mine.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
                    </optgroup>
                  )}
                  {others.length > 0 && (
                    <optgroup label={t('create.spaceEmployees')}>
                      {others.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
                    </optgroup>
                  )}
                </select>
              )}
            </FormField>
            {error && <p className="text-13 text-[var(--error-fg)]" role="alert">{error}</p>}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>{t('common.cancel')}</Button>
              <Button type="submit" variant="primary" disabled={!canSubmit} loading={busy}>{t('create.submit')}</Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

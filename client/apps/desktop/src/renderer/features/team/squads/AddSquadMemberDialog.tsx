/**
 * 添加小队成员（照 Multica add-member dialog）：搜索团队空间成员与数字员工，选一个，角色可选。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

import { matchesPinyin } from '../employees/activity';
import { DialogHeader } from '../issues/DialogHeader';
import { ActorAvatar } from '../issues/pickers';
import type { SpaceMember } from '../spaces/useSpace';
import type { SquadMemberType, TeamEmployeeLite } from './squadData';

interface Candidate {
  type: SquadMemberType;
  id: string;
  name: string;
  avatar: string;
}

export function AddSquadMemberDialog({
  open,
  onOpenChange,
  members,
  employees,
  existing,
  onAdd,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  members: SpaceMember[];
  employees: TeamEmployeeLite[];
  /** 已在小队里的 `类型:id` */
  existing: Set<string>;
  onAdd: (type: SquadMemberType, id: string, role: string) => Promise<boolean>;
}) {
  const { t } = useTranslation('teamSquads');
  const [q, setQ] = useState('');
  const [picked, setPicked] = useState<Candidate | null>(null);
  const [role, setRole] = useState('');
  const [busy, setBusy] = useState(false);

  const reset = () => {
    setQ('');
    setPicked(null);
    setRole('');
  };
  const needle = q.trim().toLowerCase();
  const match = (c: Candidate) => !existing.has(`${c.type}:${c.id}`) && (c.name.toLowerCase().includes(needle) || matchesPinyin(c.name, needle));
  const humans = members.filter((m) => m.kind !== 'ai')
    .map((m): Candidate => ({ type: 'member', id: m.user_id, name: m.display_name || m.username, avatar: '' }))
    .filter(match);
  const bots = employees.map((e): Candidate => ({ type: 'employee', id: e.id, name: e.name, avatar: e.avatar }))
    .filter(match);

  const submit = async () => {
    if (!picked) return;
    setBusy(true);
    const ok = await onAdd(picked.type, picked.id, role.trim());
    setBusy(false);
    if (ok) {
      reset();
      onOpenChange(false);
    }
  };

  const section = (label: string, list: Candidate[]) => list.length > 0 && (
    <div>
      <div className="px-2 pb-1 pt-2 text-12 text-muted-foreground">{label}</div>
      <ul role="listbox" aria-label={label}>
        {list.map((c) => (
          <li key={`${c.type}:${c.id}`} role="option" aria-label={c.name} aria-selected={picked?.id === c.id && picked.type === c.type}
            className={cn('flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-13 hover:bg-[var(--surface-hover)]',
              picked?.id === c.id && picked.type === c.type && 'bg-[var(--surface-hover)]')}
            onClick={() => setPicked(c)}>
            <ActorAvatar name={c.name} type={c.type} id={c.id} className="h-5 w-5 text-10" />
            <span className="truncate">{c.name}</span>
          </li>
        ))}
      </ul>
    </div>
  );

  return (
    <Dialog.Root open={open} onOpenChange={(next) => {
      if (!next) reset();
      onOpenChange(next);
    }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto h-fit w-[440px] max-w-[calc(100vw-32px)]"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <DialogHeader title={t('addMember.title')} subtitle={t('addMember.description')} />
          <div className="flex flex-col gap-3 px-6 pb-5 pt-2">
            <Input value={q} onChange={setQ} placeholder={t('addMember.search')} ariaLabel={t('addMember.search')} autoFocus />
            <div className="max-h-64 overflow-auto rounded-lg border border-[var(--border-default)] p-1">
              {section(t('addMember.members'), humans)}
              {section(t('addMember.employees'), bots)}
              {humans.length + bots.length === 0 && (
                <p className="px-2 py-3 text-13 text-muted-foreground">{t('addMember.empty')}</p>
              )}
            </div>
            <Input value={role} onChange={setRole} placeholder={t('addMember.rolePlaceholder')}
              ariaLabel={t('addMember.role')} maxLength={256} />
            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" size="md" onClick={() => { reset(); onOpenChange(false); }}>{t('common.cancel')}</Button>
              <Button type="button" variant="cta" size="md" disabled={!picked || busy} loading={busy} onClick={() => void submit()}>
                {t('addMember.add')}
              </Button>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

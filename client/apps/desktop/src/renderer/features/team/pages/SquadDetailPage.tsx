/**
 * 小队详情（照 Multica squad-detail-page）：左侧属性（队长 / 成员 / 创建者 / 时间、描述、归档），
 * 右侧页签「成员 | 指引」。名称可直接改。收到本小队的 `squad:*`、`run:*`、`employee:*` 或 `reset` 重取。
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Textarea } from '@/components/ui/input';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { TeamPage } from '../components/TeamPage';
import { useTeamEvents } from '../events';
import { teamPath, useTeamSpaceId } from '../nav';
import { SquadAvatar } from '../squads/SquadAvatar';
import { SquadMembersTab } from '../squads/SquadMembersTab';
import {
  formatDate,
  squadErrorText,
  squadPath,
  useEmployees,
  useSquadViewer,
  wireable,
  type Squad,
  type SquadMember,
  type SquadMemberStatus,
  type SquadMemberType,
} from '../squads/squadData';

type Tab = 'members' | 'instructions';

function Prop({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-2 py-1 text-13">
      <span className="w-20 shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 flex-1 truncate">{children}</span>
    </div>
  );
}

/** 点一下变输入框，回车 / 失焦保存，Esc 放弃。 */
function InlineName({ value, editable, label, onSave }: {
  value: string;
  editable: boolean;
  label: string;
  onSave: (name: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  if (!editable || draft === null) {
    return editable ? (
      <button type="button" className="truncate text-left hover:underline" aria-label={label}
        onClick={() => setDraft(value)}>{value}</button>
    ) : <span className="truncate">{value}</span>;
  }
  const commit = () => {
    if (draft.trim() && draft.trim() !== value) onSave(draft.trim());
    setDraft(null);
  };
  return (
    <input autoFocus aria-label={label} value={draft} maxLength={128}
      className="min-w-0 flex-1 rounded border border-[var(--border-default)] bg-[var(--surface-elevated)] px-1.5 text-sm"
      onChange={(e) => setDraft(e.target.value)} onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit();
        if (e.key === 'Escape') setDraft(null);
      }} />
  );
}

export function SquadDetailPage() {
  const { t, i18n } = useTranslation('teamSquads');
  const { confirm } = useConfirmDialog();
  const navigate = useNavigate();
  const spaceId = useTeamSpaceId();
  const squadId = useParams<{ squadId: string }>().squadId ?? '';
  const { isAdmin, members: spaceMembers } = useSquadViewer(spaceId);
  const employees = useEmployees(spaceId);
  const [squad, setSquad] = useState<Squad | null>(null);
  const [missing, setMissing] = useState(false);
  const [members, setMembers] = useState<SquadMember[]>([]);
  const [statuses, setStatuses] = useState<SquadMemberStatus[]>([]);
  const [tab, setTab] = useState<Tab>('members');
  const [descDraft, setDescDraft] = useState<string | null>(null);
  const [instructions, setInstructions] = useState<string | null>(null);

  const base = squadPath(squadId);
  const loadStatus = useCallback(() => {
    teamApi.get<SquadMemberStatus[]>(`${base}/members/status`).then(setStatuses).catch(() => setStatuses([]));
  }, [base]);
  const load = useCallback(() => {
    teamApi
      .get<Squad>(base)
      .then((value) => {
        setSquad(value);
        setMissing(false);
      })
      .catch(() => setMissing(true));
    teamApi.get<SquadMember[]>(`${base}/members`).then(setMembers).catch(() => setMembers([]));
    loadStatus();
  }, [base, loadStatus]);
  useEffect(load, [load]);
  useTeamEvents((e) => {
    if (e.type === 'reset') load();
    else if (e.type.startsWith('squad:') && (e.payload as { squad?: { id?: string } })?.squad?.id === squadId) load();
    else if ((e.type.startsWith('run:') || e.type.startsWith('employee:')) && e.space_id === spaceId) loadStatus();
  });

  if (missing) {
    return <TeamPage title={t('page.title')}><p className="p-6 text-13 text-muted-foreground">{t('detail.notFound')}</p></TeamPage>;
  }
  if (!squad) return <TeamPage title={t('page.title')} />;

  const canManage = Boolean(squad.can_manage) && !squad.archived_at;
  const dirty = instructions !== null && instructions !== squad.instructions;

  const run = async (fn: () => Promise<unknown>, success: string) => {
    try {
      await fn();
      toast.success(success);
      load();
      return true;
    } catch (error) {
      toast.error(squadErrorText(t, error));
      return false;
    }
  };
  const patch = (body: Record<string, unknown>, success: string) => run(() => teamApi.patch(base, body), success);
  const memberPath = (m: SquadMember) =>
    `${base}/members/${encodeURIComponent(m.member_type)}/${encodeURIComponent(m.member_id)}`;

  const archive = async () => {
    const ok = await confirm({
      title: t('archive.title'),
      description: t('archive.description', { name: squad.name }),
      confirmText: t('archive.confirm'),
      confirmVariant: 'destructive',
    });
    if (ok && await run(() => teamApi.del(base), t('archive.success'))) navigate(teamPath(spaceId, 'squads'));
  };

  const switchTab = async (next: Tab) => {
    if (next === tab) return;
    if (dirty && !(await confirm({
      title: t('discard.title'), description: t('discard.description'), confirmText: t('discard.confirm'),
      cancelText: t('discard.keep'), confirmVariant: 'destructive',
    }))) return;
    setInstructions(null);
    setTab(next);
  };

  return (
    <TeamPage title={(
      <span className="flex min-w-0 items-center gap-2">
        <SquadAvatar avatar={squad.avatar} name={squad.name} size={22} />
        <InlineName value={squad.name} editable={canManage} label={t('detail.rename')}
          onSave={(name) => void patch({ name }, t('detail.saved'))} />
        {squad.archived_at && <span className="rounded bg-[var(--surface-chip)] px-1.5 text-11">{t('detail.archived')}</span>}
      </span>
    )}>
      <div className="flex h-full min-h-0">
        <aside className="w-[280px] shrink-0 overflow-auto border-r border-[var(--border-default)] p-4">
          <div className="mb-2 text-12 font-medium text-muted-foreground">{t('detail.details')}</div>
          <Prop label={t('detail.leader')}>
            <span className="inline-flex items-center gap-1.5">
              <SquadAvatar avatar={squad.leader_avatar} name={squad.leader_name} size={18} />
              {squad.leader_name}
            </span>
          </Prop>
          <Prop label={t('detail.members')}>{squad.member_count}</Prop>
          <Prop label={t('detail.creator')}>{squad.creator_name}</Prop>
          <Prop label={t('detail.created')}>{formatDate(squad.created_at, i18n.language)}</Prop>
          <Prop label={t('detail.updated')}>{formatDate(squad.updated_at, i18n.language)}</Prop>
          <div className="mb-1 mt-4 text-12 font-medium text-muted-foreground">{t('detail.description')}</div>
          {descDraft === null ? (
            <button type="button" disabled={!canManage} onClick={() => setDescDraft(squad.description)}
              className={cn('w-full whitespace-pre-wrap rounded-md p-1.5 text-left text-13',
                canManage && 'hover:bg-[var(--surface-hover)]', !squad.description && 'text-[var(--text-placeholder)]')}>
              {squad.description || t('detail.descriptionEmpty')}
            </button>
          ) : (
            <div className="flex flex-col gap-2">
              <Textarea rows={4} autoFocus value={descDraft} onChange={setDescDraft} aria-label={t('detail.description')}
                placeholder={t('detail.descriptionPlaceholder')} />
              <div className="flex justify-end gap-2">
                <Button size="xs" variant="secondary" onClick={() => setDescDraft(null)}>{t('common.cancel')}</Button>
                <Button size="xs" variant="primary" onClick={() => void patch({ description: descDraft }, t('detail.saved'))
                  .then((ok) => ok && setDescDraft(null))}>
                  {t('common.save')}
                </Button>
              </div>
            </div>
          )}
          {canManage && (
            <Button className="mt-6 w-full" size="sm" variant="secondary" tone="danger" onClick={() => void archive()}>
              {t('archive.action')}
            </Button>
          )}
        </aside>
        <div className="min-w-0 flex-1 overflow-auto p-4">
          <div role="tablist" className="mb-4 flex gap-4 border-b border-[var(--border-default)]">
            {(['members', 'instructions'] as const).map((k) => (
              <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => void switchTab(k)}
                className={cn('-mb-px border-b-2 pb-2 text-13', tab === k
                  ? 'border-[var(--text-primary)] font-medium' : 'border-transparent text-muted-foreground')}>
                {t(`tabs.${k}`)}
              </button>
            ))}
          </div>
          {tab === 'members' ? (
            <SquadMembersTab
              squad={squad}
              members={members}
              statuses={statuses}
              canManage={canManage}
              spaceMembers={spaceMembers}
              employees={wireable(employees, isAdmin)}
              onAdd={(type: SquadMemberType, id: string, role: string) =>
                run(() => teamApi.post(`${base}/members`, { member_type: type, member_id: id, role }), t('toasts.memberAdded'))}
              onRemove={(m) => void run(() => teamApi.del(memberPath(m)), t('toasts.memberRemoved'))}
              onRole={(m, role) => void run(() => teamApi.patch(memberPath(m), { role }), t('toasts.roleUpdated'))}
              onMakeLeader={(m) => void patch({ leader_id: m.member_id }, t('toasts.leaderUpdated'))}
            />
          ) : (
            <div className="flex max-w-3xl flex-col gap-3">
              <p className="text-13 text-muted-foreground">{t('instructions.description')}</p>
              <Textarea rows={14} value={instructions ?? squad.instructions} disabled={!canManage}
                aria-label={t('tabs.instructions')} placeholder={t('instructions.placeholder')}
                onChange={setInstructions} />
              {canManage && (
                <div className="flex items-center justify-end gap-3">
                  {dirty && <span className="text-12 text-muted-foreground">{t('instructions.unsaved')}</span>}
                  <Button size="sm" variant="primary" disabled={!dirty}
                    onClick={() => void patch({ instructions }, t('toasts.instructionsSaved'))
                      .then((ok) => ok && setInstructions(null))}>
                    {t('common.save')}
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </TeamPage>
  );
}

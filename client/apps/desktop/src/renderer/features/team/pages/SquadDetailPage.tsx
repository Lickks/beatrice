/**
 * 小队详情（照 Multica squad-detail-page）：页头和小队列表同款（图标 + 大标题），标题是「小队 › 名称」，点「小队」回列表；
 * 页头最右「⋯」菜单里是红字「归档小队」。
 * 左侧一张卡片：48px 头像（可换）、名称（点了就地改）、描述（点了就地改，Esc 放弃、点别处保存），分隔线下是队长 / 成员 / 创建者 / 时间；
 * 右侧一张卡片，页签「成员 | 指引」。宽度不够时两张卡片上下排。
 * 收到本小队的 `squad:*`、`run:*`、`employee:*` 或 `reset` 重取。
 */
import { ChevronRight, MoreHorizontal, Users } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Textarea } from '@/components/ui/input';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../api';
import { LoadFailed, SkeletonDetail } from '../components/LoadStates';
import { TeamPage } from '../components/TeamPage';
import { useTeamEvents } from '../events';
import { IssueCatalogProvider } from '../issues/catalog';
import { ActorAvatar } from '../issues/pickers';
import { teamPath, useTeamSpaceId } from '../nav';
import { readAvatarFile, SquadAvatar } from '../squads/SquadAvatar';
import { SquadMembersTab } from '../squads/SquadMembersTab';
import {
  formatDate,
  SQUAD_CARD,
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
    <>
      <dt className="py-1 text-[var(--text-secondary)]">{label}</dt>
      <dd className="flex min-w-0 items-center gap-1.5 py-1 text-[var(--text-primary)]">{children}</dd>
    </>
  );
}

/** 点一下变输入框，回车 / 失焦保存，Esc 放弃。 */
function InlineName({ value, editable, label, onSave }: {
  value: string;
  editable: boolean;
  label: string;
  onSave: (name: string) => void;
}) {
  const [draft, setDraft] = useState<{ error: unknown } | null>(null);
  const text = 'text-lg font-semibold leading-tight text-[var(--msg-assistant-text)]';
  if (!editable || draft === null) {
    return editable ? (
      <button type="button" aria-label={label} onClick={() => setDraft(value)}
        className={cn(text, '-mx-1 self-start rounded px-1 text-left hover:bg-[var(--surface-hover)]')}>{value}</button>
    ) : <span className={text}>{value}</span>;
  }
  const commit = () => {
    if (draft.trim() && draft.trim() !== value) onSave(draft.trim());
    setDraft(null);
  };
  return (
    <input autoFocus aria-label={label} value={draft} maxLength={128}
      className={cn(text, 'w-full rounded border border-[var(--border-default)] bg-[var(--surface-elevated)] px-1 outline-none')}
      onChange={(e) => setDraft(e.target.value)} onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) commit();
        if (e.key === 'Escape') setDraft(null);
      }} />
  );
}

export function SquadDetailPage() {
  const spaceId = useTeamSpaceId();
  return (
    <IssueCatalogProvider spaceId={spaceId}>
      <SquadDetail spaceId={spaceId} />
    </IssueCatalogProvider>
  );
}

function SquadDetail({ spaceId }: { spaceId: string }) {
  const { t, i18n } = useTranslation('teamSquads');
  const { confirm } = useConfirmDialog();
  const navigate = useNavigate();
  const squadId = useParams<{ squadId: string }>().squadId ?? '';
  const { isAdmin, members: spaceMembers } = useSquadViewer(spaceId);
  const employees = useEmployees(spaceId);
  const [squad, setSquad] = useState<Squad | null>(null);
  const [missing, setMissing] = useState(false);
  /** 非 404 的失败（断网、500）：首次取不到时整页提示并可重试，不再冒充「不存在」 */
  const [loadError, setLoadError] = useState<{ error: unknown } | null>(null);
  const [members, setMembers] = useState<SquadMember[]>([]);
  const [statuses, setStatuses] = useState<SquadMemberStatus[]>([]);
  const [tab, setTab] = useState<Tab>('members');
  const [descDraft, setDescDraft] = useState<string | null>(null);
  const [instructions, setInstructions] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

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
        setLoadError(null);
      })
      .catch((error) => {
        const e = decodeTeamError(error);
        if (e.status === 404) setMissing(true);
        else setLoadError({ error });
      });
    teamApi.get<SquadMember[]>(`${base}/members`).then(setMembers).catch(() => setMembers([]));
    loadStatus();
  }, [base, loadStatus]);
  useEffect(load, [load]);
  useTeamEvents((e) => {
    if (e.type === 'reset') load();
    else if (e.type.startsWith('squad:') && (e.payload as { squad?: { id?: string } })?.squad?.id === squadId) load();
    else if ((e.type.startsWith('run:') || e.type.startsWith('employee:')) && e.space_id === spaceId) loadStatus();
  });

  const crumb = (leaf?: ReactNode) => (
    <span className="flex min-w-0 items-center gap-1.5">
      <button type="button" className="shrink-0 font-normal text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
        style={WINDOW_NO_DRAG_STYLE} onClick={() => navigate(teamPath(spaceId, 'squads'))}>
        {t('page.title')}
      </button>
      {leaf && <ChevronRight size={16} className="shrink-0 text-[var(--text-tertiary)]" />}
      {leaf}
    </span>
  );

  if (missing || !squad) {
    const backToList = (
      <Button size="sm" compact tone="quiet" onClick={() => navigate(teamPath(spaceId, 'squads'))}>
        {t('detail.backToList')}
      </Button>
    );
    return (
      <TeamPage title={crumb()} icon={Users}>
        {missing ? (
          <LoadFailed title={t('detail.notFoundTitle')} message={t('detail.notFound')}>
            {backToList}
          </LoadFailed>
        ) : loadError !== null ? (
          <LoadFailed
            title={t('detail.loadFailedTitle')}
            message={squadErrorText(t, loadError.error)}
            onRetry={() => {
              setLoadError(null);
              load();
            }}
          >
            {backToList}
          </LoadFailed>
        ) : (
          <SkeletonDetail aside />
        )}
      </TeamPage>
    );
  }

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

  const saveDesc = () => {
    if (descDraft === null) return;
    if (descDraft === squad.description) setDescDraft(null);
    else void patch({ description: descDraft }, t('detail.saved')).then((ok) => ok && setDescDraft(null));
  };

  const archive = async (kind: 'archive' | 'delete') => {
    const ok = await confirm({
      title: t(`${kind}.title`),
      description: t(`${kind}.description`, { name: squad.name }),
      confirmText: t(`${kind}.confirm`),
      confirmVariant: 'destructive',
    });
    const path = kind === 'delete' ? `${base}?permanent=true` : base;
    if (ok && await run(() => teamApi.del(path), t(`${kind}.success`))) navigate(teamPath(spaceId, 'squads'));
  };

  const remove = async (m: SquadMember) => {
    const ok = await confirm({
      title: t('members.removeTitle', { name: m.name }),
      description: t('members.removeDescription', { name: m.name, squad: squad.name }),
      confirmText: t('members.removeConfirm'),
      confirmVariant: 'destructive',
    });
    if (ok) await run(() => teamApi.del(memberPath(m)), t('toasts.memberRemoved'));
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
    <TeamPage
      icon={Users}
      title={crumb(
        <>
          <span className="truncate" title={squad.name}>{squad.name}</span>
          {squad.archived_at && (
            <span className="shrink-0 rounded bg-[var(--surface-chip)] px-1.5 py-0.5 text-11 font-normal text-[var(--text-secondary)]">
              {t('detail.archived')}
            </span>
          )}
        </>,
      )}
      actions={squad.can_manage && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="secondary" tone="quiet" compact aria-label={t('detail.menu')}>
              <MoreHorizontal size={16} />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {!squad.archived_at && (
              <DropdownMenuItem className="text-[var(--error-fg)]" onSelect={() => void archive('archive')}>
                {t('detail.archiveSquad')}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem className="text-[var(--error-fg)]" onSelect={() => void archive('delete')}>
              {t('delete.action')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    >
      <div className="flex min-h-full flex-col gap-4 p-4 lg:h-full lg:flex-row lg:p-6">
        <aside className={cn(SQUAD_CARD, 'flex shrink-0 flex-col lg:w-[300px] lg:overflow-y-auto')}>
          <div className="flex flex-col gap-3 border-b border-[var(--settings-theme-card-border)] p-5">
            {canManage ? (
              <>
                <button type="button" className="self-start rounded-lg" aria-label={t('detail.changeAvatar')}
                  title={t('detail.changeAvatar')} onClick={() => fileRef.current?.click()}>
                  <SquadAvatar avatar={squad.avatar} name={squad.name} size={48} className="rounded-lg" />
                </button>
                <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file) {
                    void readAvatarFile(file)
                      .then((avatar) => patch({ avatar }, t('detail.saved')))
                      .catch(() => toast.error(t('errors.avatar')));
                  }
                }} />
              </>
            ) : (
              <SquadAvatar avatar={squad.avatar} name={squad.name} size={48} className="rounded-lg" />
            )}
            <div className="flex min-w-0 flex-col gap-1">
              <InlineName value={squad.name} editable={canManage} label={t('detail.rename')}
                onSave={(name) => void patch({ name }, t('detail.saved'))} />
              {descDraft === null ? (
                canManage ? (
                  <button type="button" aria-label={t('detail.description')} onClick={() => setDescDraft(squad.description)}
                    className={cn('-mx-1 self-start whitespace-pre-wrap rounded px-1 text-left text-13 hover:bg-[var(--surface-hover)]',
                      squad.description ? 'text-[var(--text-secondary)]' : 'text-[var(--text-tertiary)]')}>
                    {squad.description || t('detail.descriptionEmpty')}
                  </button>
                ) : squad.description ? (
                  <p className="whitespace-pre-wrap text-13 text-[var(--text-secondary)]">{squad.description}</p>
                ) : null
              ) : (
                // 焦点离开整块（不是挪到「取消 / 保存」上）就保存；Esc 放弃
                <div className="flex flex-col gap-2" onBlur={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) saveDesc();
                }}>
                  <Textarea rows={4} autoFocus value={descDraft} onChange={setDescDraft} aria-label={t('detail.description')}
                    placeholder={t('detail.descriptionPlaceholder')} onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.stopPropagation();
                        setDescDraft(null);
                      }
                    }} />
                  <div className="flex justify-end gap-2">
                    <Button size="xs" variant="secondary" onClick={() => setDescDraft(null)}>{t('common.cancel')}</Button>
                    <Button size="xs" variant="cta" onClick={saveDesc}>{t('common.save')}</Button>
                  </div>
                </div>
              )}
            </div>
          </div>
          <div className="px-5 py-4">
            <div className="mb-1 text-11 font-medium text-[var(--text-tertiary)]">{t('detail.details')}</div>
            <dl className="grid grid-cols-[5rem_minmax(0,1fr)] gap-x-2 text-13">
              <Prop label={t('detail.leader')}>
                <ActorAvatar name={squad.leader_name} type="employee" id={squad.leader_id} hoverCard className="h-5 w-5 text-10" />
                <span className="truncate">{squad.leader_name}</span>
              </Prop>
              <Prop label={t('detail.members')}>{squad.member_count}</Prop>
              <Prop label={t('detail.creator')}>
                <ActorAvatar name={squad.creator_name} type="member" id={squad.creator_id} hoverCard className="h-5 w-5 text-10" />
                <span className="truncate">{squad.creator_name}</span>
              </Prop>
              <Prop label={t('detail.created')}>{formatDate(squad.created_at, i18n.language)}</Prop>
              <Prop label={t('detail.updated')}>{formatDate(squad.updated_at, i18n.language)}</Prop>
            </dl>
          </div>
        </aside>
        <section className={cn(SQUAD_CARD, 'flex min-w-0 flex-1 flex-col lg:min-h-0')}>
          <div role="tablist" className="flex shrink-0 gap-5 border-b border-[var(--settings-theme-card-border)] px-5 pt-3">
            {(['members', 'instructions'] as const).map((k) => (
              <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => void switchTab(k)}
                className={cn('-mb-px border-b-2 pb-2.5 text-13', tab === k
                  ? 'border-[var(--text-primary)] font-medium text-[var(--text-primary)]'
                  : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]')}>
                {t(`tabs.${k}`)}
              </button>
            ))}
          </div>
          <div className="min-h-0 flex-1 overflow-auto p-5">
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
                onRemove={(m) => void remove(m)}
                onRole={(m, role) => void run(() => teamApi.patch(memberPath(m), { role }), t('toasts.roleUpdated'))}
                onMakeLeader={(m) => void patch({ leader_id: m.member_id }, t('toasts.leaderUpdated'))}
              />
            ) : (
              <div className="flex max-w-3xl flex-col gap-3">
                <p className="text-13 text-[var(--text-secondary)]">{t('instructions.description')}</p>
                <Textarea rows={14} value={instructions ?? squad.instructions} disabled={!canManage}
                  aria-label={t('tabs.instructions')} placeholder={t('instructions.placeholder')}
                  onChange={setInstructions} />
                {canManage && (
                  <div className="flex items-center justify-end gap-3">
                    {dirty && <span className="text-12 text-[var(--text-secondary)]">{t('instructions.unsaved')}</span>}
                    <Button size="sm" variant="cta" disabled={!dirty}
                      onClick={() => void patch({ instructions }, t('toasts.instructionsSaved'))
                        .then((ok) => ok && setInstructions(null))}>
                      {t('common.save')}
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>
        </section>
      </div>
    </TeamPage>
  );
}

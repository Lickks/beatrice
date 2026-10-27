/**
 * 小队列表（照 Multica squads-page）：页头照 Solo 自动化页（图标 + 标题 + 共 N 个 + 深色「新建小队」），
 * 「我的 / 全部 / 已归档」切换（页头的「共 N 个」跟着当前切换），表格放在设置卡片同款底上：小队（头像 + 名称 + 描述）| 队长 | 成员（圆形头像叠放 + N 人）|
 * 创建者 | 创建时间；页面窄时收起创建者、创建时间两列。没有小队时是带说明的空状态。行菜单归档（创建者与 owner/admin）。
 * 收到 `squad:*` / `reset` 重取。
 */
import { Archive, MoreHorizontal, Plus, Users } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { toast } from '@/lib/toast';

import { teamApi } from '../api';
import { useContextMenu } from '../components/contextMenu';
import { TeamPage } from '../components/TeamPage';
import { useTeamEvents } from '../events';
import { EmptyState } from '../inbox/EmptyState';
import { IssueCatalogProvider } from '../issues/catalog';
import { ActorAvatar } from '../issues/pickers';
import { teamPath, useTeamSpaceId } from '../nav';
import { CreateSquadDialog } from '../squads/CreateSquadDialog';
import { SquadAvatar } from '../squads/SquadAvatar';
import {
  formatDate,
  squadErrorText,
  squadPath,
  squadsPath,
  SQUAD_CARD,
  useEmployees,
  useSquadViewer,
  wireable,
  type Squad,
} from '../squads/squadData';

type Scope = 'mine' | 'all' | 'archived';

/** 表格宽度不到这个数时收起「创建者」「创建时间」（900 宽窗口、侧栏展开时） */
const SHOW_META_WIDTH = 720;

export function SquadsPage() {
  const spaceId = useTeamSpaceId();
  return (
    <IssueCatalogProvider spaceId={spaceId}>
      <SquadsList spaceId={spaceId} />
    </IssueCatalogProvider>
  );
}

function SquadsList({ spaceId }: { spaceId: string }) {
  const { t, i18n } = useTranslation('teamSquads');
  const { confirm } = useConfirmDialog();
  const navigate = useNavigate();
  const { myId, isAdmin, members } = useSquadViewer(spaceId);
  const employees = useEmployees(spaceId);
  const [squads, setSquads] = useState<Squad[] | null>(null);
  const [scope, setScope] = useState<Scope>('all');
  const [creating, setCreating] = useState(false);

  const load = useCallback(() => {
    teamApi
      .get<Squad[]>(`${squadsPath(spaceId)}?include_archived=true`)
      .then((rows) => setSquads(Array.isArray(rows) ? rows : []))
      .catch((error) => {
        setSquads([]);
        toast.error(squadErrorText(t, error));
      });
  }, [spaceId, t]);
  useEffect(load, [load]);
  useTeamEvents((e) => {
    if (e.type === 'reset' || (e.type.startsWith('squad:') && e.space_id === spaceId)) load();
  });

  const lists = useMemo(() => {
    const all = (squads ?? []).filter((s) => !s.archived_at);
    return {
      all,
      mine: all.filter((s) => myId && s.creator_id === myId),
      archived: (squads ?? []).filter((s) => s.archived_at),
    };
  }, [squads, myId]);
  const rows = lists[scope];
  const none = squads !== null && lists.all.length === 0 && lists.archived.length === 0;
  const boxRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(Number.POSITIVE_INFINITY);
  useEffect(() => {
    const el = boxRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, [none]);
  const showMeta = width >= SHOW_META_WIDTH;

  // 行上右键弹「…」那份菜单：整张表一份，记住右键的是哪个小队
  const ctx = useContextMenu();
  const [menuId, setMenuId] = useState<string | null>(null);
  // 没归档的：归档、删除；已归档的只剩删除
  const rowItems = (squad: Squad) => (
    <>
      {!squad.archived_at && (
        <DropdownMenuItem className="text-[var(--error-fg)]" onSelect={() => void remove(squad, 'archive')}>
          {t('archive.action')}
        </DropdownMenuItem>
      )}
      <DropdownMenuItem className="text-[var(--error-fg)]" onSelect={() => void remove(squad, 'delete')}>
        {t('delete.action')}
      </DropdownMenuItem>
    </>
  );
  const remove = async (squad: Squad, kind: 'archive' | 'delete') => {
    const ok = await confirm({
      title: t(`${kind}.title`),
      description: t(`${kind}.description`, { name: squad.name }),
      confirmText: t(`${kind}.confirm`),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    try {
      await teamApi.del(`${squadPath(squad.id)}${kind === 'delete' ? '?permanent=true' : ''}`);
      toast.success(t(`${kind}.success`));
      load();
    } catch (error) {
      toast.error(squadErrorText(t, error));
    }
  };

  const newButton = (size: 'sm' | 'md') => (
    <Button variant="cta" size={size} compact onClick={() => setCreating(true)}>
      <Plus className="h-3.5 w-3.5" />
      {t('page.new')}
    </Button>
  );
  const th = 'whitespace-nowrap px-3 py-2 font-normal';

  return (
    <TeamPage
      title={t('page.title')}
      icon={Users}
      count={squads !== null ? t('page.count', { count: rows.length }) : undefined}
      actions={!none && newButton('md')}
    >
      {none ? (
        <EmptyState icon={Users} title={t('page.empty')} hint={t('page.emptyHint')} action={newButton('sm')} />
      ) : (
        <div className="flex flex-col gap-3 px-6 py-4">
          <SegmentedControl<Scope>
            aria-label={t('page.scope')}
            value={scope}
            height={28}
            optionHeight={24}
            onValueChange={setScope}
            options={(['mine', 'all', 'archived'] as Scope[]).map((s) => ({
              value: s,
              label: `${t(`scope.${s}`)} ${lists[s].length}`,
            }))}
            className="self-start"
          />
          <div ref={boxRef} className={`${SQUAD_CARD} overflow-hidden`}>
            {squads !== null && rows.length === 0 ? (
              scope === 'archived' ? (
                <EmptyState icon={Archive} title={t('page.archivedEmpty')} />
              ) : (
                <p className="px-4 py-10 text-center text-13 text-[var(--text-secondary)]">{t('page.mineEmpty')}</p>
              )
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-13">
                  <thead>
                    <tr className="border-b border-[var(--settings-theme-card-border)] text-left text-12 text-[var(--text-secondary)]">
                      <th className={`${th} pl-4`}>{t('table.name')}</th>
                      <th className={th}>{t('table.leader')}</th>
                      <th className={th}>{t('table.members')}</th>
                      {showMeta && <th className={th}>{t('table.creator')}</th>}
                      {showMeta && <th className={th}>{t('table.created')}</th>}
                      <th className="w-10" />
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((s) => {
                      const canManage = isAdmin || s.creator_id === myId;
                      return (
                        <tr
                          key={s.id}
                          className="cursor-pointer border-b border-[var(--settings-theme-card-border)] last:border-0 hover:bg-[var(--surface-hover)]"
                          onClick={() => navigate(teamPath(spaceId, `squads/${s.id}`))}
                          onContextMenu={
                            canManage
                              ? (e) => {
                                  setMenuId(s.id);
                                  ctx.onContextMenu(e);
                                }
                              : undefined
                          }
                        >
                          <td className="w-full max-w-0 py-2.5 pl-4 pr-3">
                            <div className="flex min-w-0 items-center gap-2.5">
                              <SquadAvatar avatar={s.avatar} name={s.name} size={28} />
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5">
                                  <span className="truncate font-medium text-[var(--text-primary)]">{s.name}</span>
                                  {s.archived_at && (
                                    <span className="shrink-0 rounded bg-[var(--surface-chip)] px-1 text-[10px] text-[var(--text-tertiary)]">
                                      {t('detail.archived')}
                                    </span>
                                  )}
                                </div>
                                {s.description && (
                                  <div className="truncate text-12 text-[var(--text-secondary)]">{s.description}</div>
                                )}
                              </div>
                            </div>
                          </td>
                          <td className="whitespace-nowrap px-3">
                            <span className="flex max-w-44 items-center gap-1.5">
                              <ActorAvatar name={s.leader_name} type="employee" id={s.leader_id} className="h-5 w-5 text-10" />
                              <span className="truncate">{s.leader_name}</span>
                            </span>
                          </td>
                          <td className="whitespace-nowrap px-3">
                            <MemberStack squad={s} label={t('table.memberCount', { count: s.member_count })} />
                          </td>
                          {showMeta && <td className="whitespace-nowrap px-3">{s.creator_name}</td>}
                          {showMeta && (
                            <td className="whitespace-nowrap px-3 text-[var(--text-secondary)]">
                              {formatDate(s.created_at, i18n.language)}
                            </td>
                          )}
                          <td className="pr-2 text-right" onClick={(e) => e.stopPropagation()}>
                            {canManage && (
                              <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                  <Button size="xs" variant="secondary" tone="quiet" compact
                                    aria-label={t('page.rowMenu', { name: s.name })}>
                                    <MoreHorizontal size={14} />
                                  </Button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end">{rowItems(s)}</DropdownMenuContent>
                              </DropdownMenu>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}
      {(() => {
        const squad = rows.find((s) => s.id === menuId);
        return squad && ctx.menu(rowItems(squad));
      })()}
      <CreateSquadDialog
        open={creating}
        onOpenChange={setCreating}
        spaceId={spaceId}
        myId={myId}
        leaders={wireable(employees, isAdmin)}
        members={members}
        onCreated={(squad) => {
          toast.success(t('create.created'));
          navigate(teamPath(spaceId, `squads/${squad.id}`));
        }}
      />
    </TeamPage>
  );
}

/** 成员列：前三个圆形头像叠放（垫卡片底色、2px 底色描边，半透明的头像底不会透出下面那个），后面写「N 人」；悬停看全部名字。 */
function MemberStack({ squad, label }: { squad: Squad; label: string }) {
  return (
    <span className="flex items-center gap-2" title={squad.member_preview.map((m) => m.name).join('、')}>
      <span className="flex items-center -space-x-1.5">
        {squad.member_preview.map((m) => (
          <span key={`${m.member_type}:${m.member_id}`}
            className="inline-flex rounded-full bg-[var(--settings-theme-card-bg)] ring-2 ring-[var(--settings-theme-card-bg)]">
            <ActorAvatar name={m.name} type={m.member_type} id={m.member_id} className="h-6 w-6 rounded-full text-10" />
          </span>
        ))}
      </span>
      <span className="text-12 text-[var(--text-secondary)]">{label}</span>
    </span>
  );
}

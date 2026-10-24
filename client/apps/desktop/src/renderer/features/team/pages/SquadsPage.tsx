/**
 * 小队列表（照 Multica squads-page）：小队（头像 + 名称 + 描述）| 队长 | 成员 | 创建者 | 创建时间，
 * 「我的 / 全部」切换，新建小队，行菜单归档（创建者与 owner/admin）。收到 `squad:*` / `reset` 重取。
 */
import { MoreHorizontal, Plus } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { toast } from '@/lib/toast';

import { teamApi } from '../api';
import { TeamPage } from '../components/TeamPage';
import { useTeamEvents } from '../events';
import { teamPath, useTeamSpaceId } from '../nav';
import { CreateSquadDialog } from '../squads/CreateSquadDialog';
import { SquadAvatar } from '../squads/SquadAvatar';
import {
  formatDate,
  squadErrorText,
  squadPath,
  squadsPath,
  useEmployees,
  useSquadViewer,
  wireable,
  type Squad,
} from '../squads/squadData';

type Scope = 'mine' | 'all';

export function SquadsPage() {
  const { t, i18n } = useTranslation('teamSquads');
  const { confirm } = useConfirmDialog();
  const navigate = useNavigate();
  const spaceId = useTeamSpaceId();
  const { myId, isAdmin } = useSquadViewer(spaceId);
  const employees = useEmployees(spaceId);
  const [squads, setSquads] = useState<Squad[] | null>(null);
  const [scope, setScope] = useState<Scope>('all');
  const [creating, setCreating] = useState(false);

  const load = useCallback(() => {
    teamApi
      .get<Squad[]>(squadsPath(spaceId))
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

  const all = squads ?? [];
  const mine = useMemo(() => all.filter((s) => myId && s.creator_id === myId), [all, myId]);
  const rows = scope === 'mine' ? mine : all;

  const archive = async (squad: Squad) => {
    const ok = await confirm({
      title: t('archive.title'),
      description: t('archive.description', { name: squad.name }),
      confirmText: t('archive.confirm'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    try {
      await teamApi.del(squadPath(squad.id));
      toast.success(t('archive.success'));
      load();
    } catch (error) {
      toast.error(squadErrorText(t, error));
    }
  };

  return (
    <TeamPage
      title={t('page.title')}
      actions={(
        <Button size="sm" variant="primary" onClick={() => setCreating(true)}>
          <Plus size={14} className="mr-1" />
          {t('page.new')}
        </Button>
      )}
    >
      <div className="flex flex-col gap-3 p-4">
        <SegmentedControl
          aria-label={t('page.scope')}
          value={scope}
          onValueChange={setScope}
          options={[
            { value: 'mine', label: `${t('scope.mine')} ${mine.length}` },
            { value: 'all', label: `${t('scope.all')} ${all.length}` },
          ]}
          className="self-start"
        />
        {squads !== null && rows.length === 0 ? (
          <p className="py-10 text-center text-13 text-muted-foreground">{t('page.empty')}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="border-b border-[var(--border-default)] text-left text-12 text-muted-foreground">
                  <th className="py-2 pr-2 font-normal">{t('table.name')}</th>
                  <th className="py-2 pr-2 font-normal">{t('table.leader')}</th>
                  <th className="py-2 pr-2 font-normal">{t('table.members')}</th>
                  <th className="py-2 pr-2 font-normal">{t('table.creator')}</th>
                  <th className="py-2 pr-2 font-normal">{t('table.created')}</th>
                  <th className="w-10" />
                </tr>
              </thead>
              <tbody>
                {rows.map((s) => {
                  const canManage = isAdmin || s.creator_id === myId;
                  return (
                    <tr key={s.id} className="cursor-pointer border-b border-[var(--border-default)] hover:bg-[var(--surface-hover)]"
                      onClick={() => navigate(teamPath(spaceId, `squads/${s.id}`))}>
                      <td className="py-2 pr-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <SquadAvatar avatar={s.avatar} name={s.name} size={28} />
                          <div className="min-w-0">
                            <div className="truncate text-13 font-medium">{s.name}</div>
                            {s.description && (
                              <div className="truncate text-12 text-muted-foreground">{s.description}</div>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="py-2 pr-2">
                        <div className="flex items-center gap-1.5 text-13">
                          <SquadAvatar avatar={s.leader_avatar} name={s.leader_name} size={20} />
                          <span className="truncate">{s.leader_name}</span>
                        </div>
                      </td>
                      <td className="py-2 pr-2">
                        <div className="flex items-center gap-1" title={s.member_preview.map((m) => m.name).join(', ')}>
                          {s.member_preview.map((m) => (
                            <SquadAvatar key={`${m.member_type}:${m.member_id}`} avatar={m.avatar} name={m.name} size={20} />
                          ))}
                          <span className="ml-1 text-12 text-muted-foreground">{s.member_count}</span>
                        </div>
                      </td>
                      <td className="py-2 pr-2 text-13">{s.creator_name}</td>
                      <td className="py-2 pr-2 text-12 text-muted-foreground">{formatDate(s.created_at, i18n.language)}</td>
                      <td className="py-2 text-right" onClick={(e) => e.stopPropagation()}>
                        {canManage && (
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button size="xs" variant="secondary" tone="quiet" compact
                                aria-label={t('page.rowMenu', { name: s.name })}>
                                <MoreHorizontal size={14} />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              <DropdownMenuItem className="text-[var(--error-fg)]" onSelect={() => void archive(s)}>
                                {t('archive.action')}
                              </DropdownMenuItem>
                            </DropdownMenuContent>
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
      <CreateSquadDialog
        open={creating}
        onOpenChange={setCreating}
        spaceId={spaceId}
        myId={myId}
        leaders={wireable(employees, isAdmin)}
        onCreated={(squad) => {
          toast.success(t('create.created'));
          navigate(teamPath(spaceId, `squads/${squad.id}`));
        }}
      />
    </TeamPage>
  );
}

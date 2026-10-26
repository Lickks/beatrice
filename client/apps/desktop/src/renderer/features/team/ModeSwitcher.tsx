/**
 * 左上角的模式切换器：Solo（个人）+ 我加入的团队空间 + 「新建团队空间」。
 * 切模式和切团队是同一个动作。它显示哪个模式，就把哪个模式记为「上次所在」。
 *
 * 按钮上的数字是「别处」团队空间的未读总数（Solo 里是全部团队空间，Team 里不算当前空间——它的数在收件箱那行），
 * 悬停逐个空间列出。点有未读的空间直接进它的收件箱，没有未读才回上次所在的页面。
 */
import { Check, ChevronDown, Plus } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
import { useAuth } from '@/contexts/AuthContext';
import { cn } from '@/lib/utils';

import { modeSpaceId, resolveModePath, saveMode, saveRoute, teamMode, type AppMode } from './modeStore';
import { teamPath } from './nav';
import { SoloAvatar, SpaceAvatar, UnreadBadge } from './NavBits';
import { CreateSpaceDialog } from './pages/CreateSpaceDialog';
import { useTeamSpaces, type TeamSpacesState } from './useTeamSpaces';

/** Team 里换到另一个团队空间时停在同类页面（任务页切过去还是任务页）；详情页回到对应列表。 */
function samePageIn(pathname: string, spaceId: string): string {
  const page = pathname.match(/^\/team\/[^/]+\/([^/?]+)/)?.[1];
  return teamPath(spaceId, page ?? 'inbox');
}

export function ModeSwitcher({
  current,
  state,
  compact = false,
}: {
  current: AppMode;
  state: TeamSpacesState;
  /** 侧栏收起时放在顶栏：只显示头像（28px 见方），名字挪进悬停提示 */
  compact?: boolean;
}) {
  const { t } = useTranslation('team');
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const { dataOwnerId } = useAuth();
  const [createOpen, setCreateOpen] = useState(false);

  useEffect(() => saveMode(dataOwnerId, current), [dataOwnerId, current]);

  const currentSpaceId = modeSpaceId(current);
  const currentSpace = state.spaces.find((s) => s.id === currentSpaceId);
  const currentName = currentSpaceId ? (currentSpace?.name ?? t('switcher.team')) : t('switcher.solo');
  const elsewhere = state.spaces.filter((s) => s.id !== currentSpaceId && (state.unread[s.id] ?? 0) > 0);
  const otherUnread = elsewhere.reduce((sum, s) => sum + state.unread[s.id], 0);
  const unreadLines = elsewhere.map((s) => t('switcher.unreadInSpace', { name: s.name, count: state.unread[s.id] }));
  const tipLines = compact ? [currentName, ...unreadLines] : unreadLines;

  /**
   * 切模式：先记下当前位置，再去 `direct`；没给 `direct` 就回目标模式上次所在的页面，没去过用 `fallback`。
   */
  const go = (mode: AppMode, fallback?: string, direct?: string) => {
    saveRoute(dataOwnerId, current, `${pathname}${search}`);
    saveMode(dataOwnerId, mode);
    if (direct) navigate(direct);
    else void resolveModePath(dataOwnerId, mode, fallback).then((path) => navigate(path));
  };

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Tip
            side="bottom"
            align="start"
            text={tipLines.length ? <div className="whitespace-pre-line break-normal">{tipLines.join('\n')}</div> : null}
          >
            <button
              type="button"
              aria-label={t('switcher.label')}
              className={cn(
                'relative flex h-7 min-w-0 items-center rounded-md text-sm text-[var(--sidebar-nav-text)]',
                'transition-colors hover:bg-titlebar-button-hover data-[state=open]:bg-titlebar-button-hover focus-visible:outline-none',
                compact ? 'w-7 shrink-0 justify-center' : 'max-w-full gap-1.5 px-2',
              )}
            >
              {currentSpaceId ? (
                <SpaceAvatar space={currentSpace ?? { id: currentSpaceId, name: '?', icon: null }} />
              ) : (
                <SoloAvatar />
              )}
              {compact ? (
                otherUnread > 0 && (
                  <span className="absolute -right-1.5 -top-0.5 flex">
                    <UnreadBadge count={otherUnread} max={9} className="h-[14px] min-w-[14px] px-1 text-10" />
                  </span>
                )
              ) : (
                <>
                  <span className="truncate font-medium">{currentName}</span>
                  <UnreadBadge count={otherUnread} max={9} />
                  <ChevronDown size={13} className="shrink-0 text-muted-foreground" />
                </>
              )}
            </button>
          </Tip>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-56">
          <DropdownMenuItem onSelect={() => go('solo')}>
            <SoloAvatar />
            <span className="ml-2 flex-1 truncate">{t('switcher.solo')}</span>
            {current === 'solo' && <Check size={14} className="ml-2 shrink-0" />}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuLabel>{t('switcher.spaces')}</DropdownMenuLabel>
          {state.spaces.map((space) => (
            <DropdownMenuItem
              key={space.id}
              onSelect={() =>
                go(
                  teamMode(space.id),
                  currentSpaceId ? samePageIn(pathname, space.id) : undefined,
                  (state.unread[space.id] ?? 0) > 0 ? teamPath(space.id, 'inbox') : undefined,
                )
              }
            >
              <SpaceAvatar space={space} />
              <span className="ml-2 flex-1 truncate">{space.name}</span>
              <UnreadBadge count={state.unread[space.id] ?? 0} className="ml-2" />
              {space.id === currentSpaceId && <Check size={14} className="ml-2 shrink-0" />}
            </DropdownMenuItem>
          ))}
          <DropdownMenuItem onSelect={() => setCreateOpen(true)}>
            <Plus size={15} strokeWidth={1.8} className="mr-2 shrink-0" />
            {t('switcher.createSpace')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <CreateSpaceDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={(space, fromTemplate) => {
          state.refresh();
          go(teamMode(space.id), undefined, fromTemplate ? teamPath(space.id, 'settings?tab=templates&install=pick') : undefined);
        }}
      />
    </>
  );
}

/** Solo 外壳里用：自己取团队空间列表。 */
export function SoloModeSwitcher({ compact = false }: { compact?: boolean }) {
  return <ModeSwitcher current="solo" state={useTeamSpaces()} compact={compact} />;
}

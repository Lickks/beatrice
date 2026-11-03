/**
 * 侧栏抬头的模式切换器：Solo（显示成登录账号的名字和头像）+ 我加入的团队空间 + 「新建团队空间」。
 * 切模式和切团队是同一个动作。它显示哪个模式，就把哪个模式记为「上次所在」。
 * 展开的侧栏里它独占标题栏下面一整行；侧栏收起时缩成头像放在标题栏。
 *
 * 按钮上的数字是「别处」团队空间的未读总数（Solo 里是全部团队空间，Team 里不算当前空间——它的数在收件箱那行），
 * 悬停逐个空间列出。菜单里当前空间只打对勾、不重复挂它的未读数。
 * 点有未读的空间直接进它的收件箱，没有未读才回上次所在的页面。
 * 还没走过 Team 首次引导、又没有团队空间的人点「新建团队空间」进首次引导（onboarding/TeamOnboarding），其余人直接弹建空间的窗口。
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
import { useAuth } from '@/contexts/AuthContext';
import { cn } from '@/lib/utils';
import { Avatar } from '@/components/avatar/Avatar';

import { TeamTip } from './components/TeamTip';
import { modeSpaceId, resolveModePath, saveMode, saveRoute, teamMode, type AppMode } from './modeStore';
import { needsOnboarding, ONBOARDING_PATH } from './onboarding/onboardingCommon';
import { teamPath } from './nav';
import { UnreadBadge } from './NavBits';
import { CreateSpaceDialog } from './pages/CreateSpaceDialog';
import { loadTeamMe } from './useTeamMe';
import { teamQueryClient } from './query/client';
import { spaceListOptions } from './query/queries';
import { TeamQueryProvider } from './query/TeamQueryProvider';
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
  /** 侧栏收起时放在标题栏：只显示头像（28px 见方），名字挪进悬停提示 */
  compact?: boolean;
}) {
  const { t } = useTranslation('team');
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const { dataOwnerId, user } = useAuth();
  const [createOpen, setCreateOpen] = useState(false);

  useEffect(() => saveMode(dataOwnerId, current), [dataOwnerId, current]);

  const currentSpaceId = modeSpaceId(current);
  const currentSpace = state.spaces.find((s) => s.id === currentSpaceId);
  const soloName = t('switcher.solo');
  const soloAvatar = <Avatar kind="member" name={user?.name ?? ''} avatar={user?.avatar} />;
  const currentName = currentSpaceId ? (currentSpace?.name ?? t('switcher.team')) : soloName;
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
          <TeamTip
            side="bottom"
            align="start"
            text={tipLines.length ? <div className="whitespace-pre-line break-normal">{tipLines.join('\n')}</div> : null}
          >
            <button
              type="button"
              aria-label={t('switcher.label')}
              className={cn(
                'relative flex min-w-0 items-center rounded-md text-sm text-[var(--sidebar-nav-text)]',
                'transition-colors focus-visible:outline-none',
                compact
                  ? 'h-7 w-7 shrink-0 justify-center hover:bg-titlebar-button-hover data-[state=open]:bg-titlebar-button-hover'
                  : 'h-9 w-full gap-2 px-2 hover:bg-sidebar-item-hover data-[state=open]:bg-sidebar-item-hover',
              )}
            >
              {currentSpaceId ? (
                <Avatar kind="space" name={currentSpace?.name ?? '?'} avatar={currentSpace?.icon} />
              ) : (
                soloAvatar
              )}
              {compact ? (
                otherUnread > 0 && (
                  <span className="absolute -right-1.5 -top-0.5 flex">
                    <UnreadBadge count={otherUnread} max={9} className="h-[14px] min-w-[14px] px-1 text-10" />
                  </span>
                )
              ) : (
                <>
                  <span className="min-w-0 flex-1 truncate text-left font-medium">{currentName}</span>
                  <UnreadBadge count={otherUnread} max={9} />
                  <ChevronDown size={13} className="shrink-0 text-muted-foreground" />
                </>
              )}
            </button>
          </TeamTip>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-56">
          <DropdownMenuItem onSelect={() => go('solo')}>
            {soloAvatar}
            <span className="ml-2 flex-1 truncate">{soloName}</span>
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
              <Avatar kind="space" name={space.name} avatar={space.icon} />
              <span className="ml-2 flex-1 truncate">{space.name}</span>
              {space.id === currentSpaceId ? (
                <Check size={14} className="ml-2 shrink-0" />
              ) : (
                <UnreadBadge count={state.unread[space.id] ?? 0} className="ml-2" />
              )}
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onSelect={() => {
              void loadTeamMe(user?.id ?? '', true).then((me) => {
                if (!needsOnboarding(me, state.spaces.length)) return setCreateOpen(true);
                saveRoute(dataOwnerId, current, `${pathname}${search}`);
                navigate(ONBOARDING_PATH);
              });
            }}
          >
            <Plus size={15} strokeWidth={1.8} className="mr-2 shrink-0" />
            {t('switcher.createSpace')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <CreateSpaceDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={(space, fromTemplate) => {
          // 先把新空间写进列表缓存：TeamLayout 发现当前空间不在列表里会把人弹回 Solo，等重取回来就晚了
          teamQueryClient.setQueryData(spaceListOptions().queryKey, (prev) =>
            prev?.some((s) => s.id === space.id) ? prev : [...(prev ?? []), space],
          );
          state.refresh();
          go(teamMode(space.id), undefined, fromTemplate ? teamPath(space.id, 'settings?tab=templates&install=pick') : undefined);
        }}
      />
    </>
  );
}

/** Solo 外壳里用：自己取团队空间列表。 */
export function SoloModeSwitcher({ compact = false }: { compact?: boolean }) {
  // Provider 同时把实时事件接到缓存失效，Solo 侧栏的团队未读数才会跟着变
  return (
    <TeamQueryProvider>
      <SoloModeSwitcherInner compact={compact} />
    </TeamQueryProvider>
  );
}

function SoloModeSwitcherInner({ compact }: { compact: boolean }) {
  return <ModeSwitcher current="solo" state={useTeamSpaces()} compact={compact} />;
}

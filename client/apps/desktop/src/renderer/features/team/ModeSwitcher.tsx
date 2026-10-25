/**
 * 左上角的模式切换器：Solo（个人）+ 我加入的团队空间 + 「新建团队空间」。
 * 切模式和切团队是同一个动作。它显示哪个模式，就把哪个模式记为「上次所在」。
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
import { AttentionDot } from '@/components/sidebar/AttentionDot';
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

export function ModeSwitcher({ current, state }: { current: AppMode; state: TeamSpacesState }) {
  const { t } = useTranslation('team');
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const { dataOwnerId } = useAuth();
  const [createOpen, setCreateOpen] = useState(false);

  useEffect(() => saveMode(dataOwnerId, current), [dataOwnerId, current]);

  const currentSpaceId = modeSpaceId(current);
  const currentSpace = state.spaces.find((s) => s.id === currentSpaceId);
  // 绿点 = 「其他团队空间有待处理」（两种模式同一个意思）：本空间的数在收件箱那行，菜单每行有各自的数
  const otherUnread = Object.entries(state.unread).reduce((sum, [id, n]) => sum + (id !== currentSpaceId && n > 0 ? n : 0), 0);

  /** 切模式：先记下当前位置，再回到目标模式上次所在的页面；没去过就用 `fallback`。 */
  const go = (mode: AppMode, fallback?: string) => {
    saveRoute(dataOwnerId, current, `${pathname}${search}`);
    saveMode(dataOwnerId, mode);
    void resolveModePath(dataOwnerId, mode, fallback).then((path) => navigate(path));
  };

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={t('switcher.label')}
            className={cn(
              'flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-md px-2 text-sm text-[var(--sidebar-nav-text)]',
              'transition-colors hover:bg-titlebar-button-hover data-[state=open]:bg-titlebar-button-hover focus-visible:outline-none',
            )}
          >
            {currentSpaceId ? (
              <SpaceAvatar space={currentSpace ?? { id: currentSpaceId, name: '?', icon: null }} />
            ) : (
              <SoloAvatar />
            )}
            <span className="truncate font-medium">
              {currentSpaceId ? (currentSpace?.name ?? t('switcher.team')) : t('switcher.solo')}
            </span>
            {otherUnread > 0 && (
              <span className="flex shrink-0" title={t('switcher.pendingElsewhere', { count: otherUnread })}>
                <AttentionDot />
              </span>
            )}
            <ChevronDown size={13} className="shrink-0 text-muted-foreground" />
          </button>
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
              onSelect={() => go(teamMode(space.id), currentSpaceId ? samePageIn(pathname, space.id) : undefined)}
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
        onCreated={(space) => {
          state.refresh();
          go(teamMode(space.id));
        }}
      />
    </>
  );
}

/** Solo 外壳里用：自己取团队空间列表。 */
export function SoloModeSwitcher() {
  return <ModeSwitcher current="solo" state={useTeamSpaces()} />;
}

/**
 * 左上角的模式切换器：Solo（个人）+ 我加入的团队空间 + 「新建团队空间」。
 * 切模式和切团队是同一个动作。它显示哪个模式，就把哪个模式记为「上次所在」。
 */
import { Check, ChevronDown, Plus, User } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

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

import { modeHomePath, modeSpaceId, saveMode, teamMode, type AppMode } from './modeStore';
import { CreateSpaceDialog } from './pages/CreateSpaceDialog';
import { useTeamSpaces, type TeamSpace, type TeamSpacesState } from './useTeamSpaces';

export function SpaceAvatar({ space }: { space: Pick<TeamSpace, 'name' | 'icon'> }) {
  return (
    <span aria-hidden className="flex size-5 shrink-0 items-center justify-center rounded-md bg-sidebar-item-active text-11 font-medium text-sidebar-item-active-foreground">
      {space.icon || space.name.slice(0, 1).toUpperCase()}
    </span>
  );
}

function CountBadge({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <span className="ml-auto min-w-5 rounded-full bg-sidebar-item-hover px-1.5 text-center text-11 tabular-nums text-muted-foreground">
      {count > 99 ? '99+' : count}
    </span>
  );
}

export function ModeSwitcher({ current, state }: { current: AppMode; state: TeamSpacesState }) {
  const { t } = useTranslation('team');
  const navigate = useNavigate();
  const { dataOwnerId } = useAuth();
  const [createOpen, setCreateOpen] = useState(false);

  useEffect(() => saveMode(dataOwnerId, current), [dataOwnerId, current]);

  const currentSpaceId = modeSpaceId(current);
  const currentSpace = state.spaces.find((s) => s.id === currentSpaceId);
  const totalUnread = Object.values(state.unread).reduce((a, b) => a + (b > 0 ? b : 0), 0);

  const go = (mode: AppMode) => {
    saveMode(dataOwnerId, mode);
    navigate(modeHomePath(mode));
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
              'transition-colors hover:bg-titlebar-button-hover focus-visible:outline-none',
            )}
          >
            {currentSpaceId ? (
              <SpaceAvatar space={currentSpace ?? { name: '?', icon: null }} />
            ) : (
              <User size={15} strokeWidth={1.8} className="shrink-0" />
            )}
            <span className="truncate font-medium">
              {currentSpaceId ? (currentSpace?.name ?? t('switcher.team')) : t('switcher.solo')}
            </span>
            {!currentSpaceId && totalUnread > 0 && (
              <AttentionDot className="shrink-0" />
            )}
            <ChevronDown size={13} className="shrink-0 text-muted-foreground" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-56">
          <DropdownMenuItem onSelect={() => go('solo')}>
            <User size={15} strokeWidth={1.8} className="mr-2 shrink-0" />
            <span className="flex-1 truncate">{t('switcher.solo')}</span>
            {current === 'solo' && <Check size={14} className="ml-2 shrink-0" />}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuLabel>{t('switcher.spaces')}</DropdownMenuLabel>
          {state.spaces.map((space) => (
            <DropdownMenuItem key={space.id} onSelect={() => go(teamMode(space.id))}>
              <SpaceAvatar space={space} />
              <span className="ml-2 flex-1 truncate">{space.name}</span>
              <CountBadge count={state.unread[space.id] ?? 0} />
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

/**
 * Team 模式整页布局（router 里与 MainLayout 平级）：左侧导航照 Multica，中间是当前页面。
 * 右侧属性栏由页面自己通过 `<TeamPage aside={...}>` 放。
 */
import {
  BarChart3,
  BookOpenText,
  Bot,
  CircleUser,
  FolderKanban,
  Inbox,
  ListTodo,
  MessageSquare,
  Pin,
  Settings,
  Users,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { NavLink, Outlet, useNavigate } from 'react-router-dom';

import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { MenuButton } from '@/components/title-bar/MenuButton';
import { WindowControls } from '@/components/title-bar/WindowControls';
import { CHROME_ACTIONS_GEOMETRY } from '@/components/layout/chromeActionsGeometry';
import { cn } from '@/lib/utils';

import { teamApi } from './api';
import { commentDrafts } from './comments/drafts';
import { useTeamEvents } from './events';
import { useInboxBanner } from './inbox/useInboxBanner';
import { ModeSwitcher } from './ModeSwitcher';
import { teamMode } from './modeStore';
import { teamPath, useTeamSpaceId } from './nav';
import { TeamSearch } from './search/TeamSearch';
import { useTeamMe } from './useTeamMe';
import { useTeamSpaces } from './useTeamSpaces';

interface NavItem {
  page: string;
  label: string;
  icon: LucideIcon;
}

export const TEAM_NAV: { group: string | null; items: NavItem[] }[] = [
  {
    group: null,
    items: [
      { page: 'inbox', label: 'inbox', icon: Inbox },
      { page: 'my-issues', label: 'myIssues', icon: CircleUser },
      { page: 'chat', label: 'chat', icon: MessageSquare },
    ],
  },
  {
    group: 'work',
    items: [
      { page: 'issues', label: 'issues', icon: ListTodo },
      { page: 'projects', label: 'projects', icon: FolderKanban },
      { page: 'autopilots', label: 'autopilots', icon: Zap },
    ],
  },
  {
    group: 'aiTeam',
    items: [
      { page: 'employees', label: 'employees', icon: Bot },
      { page: 'squads', label: 'squads', icon: Users },
      { page: 'skills', label: 'skills', icon: BookOpenText },
    ],
  },
];

export const TEAM_NAV_FOOTER: NavItem[] = [
  { page: 'usage', label: 'usage', icon: BarChart3 },
  { page: 'settings', label: 'settings', icon: Settings },
];

interface TeamPinItem {
  id: string;
  item_type: 'issue' | 'project' | 'view';
  item_id: string;
  title?: string;
}

const ROW_CLASS =
  'flex h-8 w-full items-center gap-2.5 rounded-full px-3 text-sm font-normal text-[var(--sidebar-nav-text)] transition-colors hover:bg-sidebar-item-hover';
const ROW_ACTIVE_CLASS =
  'bg-sidebar-item-active font-medium text-sidebar-item-active-foreground shadow-[inset_0_0_0_1px_var(--sidebar-item-active-border)] hover:bg-sidebar-item-active';

function NavRow({ to, icon: Icon, label, count }: { to: string; icon: LucideIcon; label: string; count?: number }) {
  return (
    <NavLink to={to} className={({ isActive }) => cn(ROW_CLASS, isActive && ROW_ACTIVE_CLASS)}>
      <Icon size={15} strokeWidth={1.8} className="shrink-0" />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {count != null && count > 0 && <span className="text-11 tabular-nums text-muted-foreground">{count}</span>}
    </NavLink>
  );
}

/** 置顶项的页面：任务 / 项目详情；保存的视图打开任务页并选中它。 */
function pinPath(pin: TeamPinItem): string {
  const id = encodeURIComponent(pin.item_id);
  if (pin.item_type === 'view') return `issues?view=${id}`;
  return `${pin.item_type === 'project' ? 'projects' : 'issues'}/${id}`;
}

function useTeamPins(spaceId: string): TeamPinItem[] {
  const [pins, setPins] = useState<TeamPinItem[]>([]);
  const refresh = useCallback(() => {
    teamApi
      .get<TeamPinItem[]>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/pins`)
      .then((list) => setPins(Array.isArray(list) ? list : []))
      .catch(() => setPins([]));
  }, [spaceId]);
  useEffect(refresh, [refresh]);
  useTeamEvents((e) => {
    // 保存的视图改名 / 删除也会改置顶的标题或把它摘掉
    if (e.type === 'reset' || ((e.type.startsWith('pin:') || e.type.startsWith('issue_view:')) && (!e.space_id || e.space_id === spaceId))) refresh();
  });
  return pins;
}

/** 别处删了团队空间、把我移出时清掉那个空间的评论草稿（照 Multica use-realtime-sync）；自己删 / 离开在设置页里清。 */
function useCommentDraftCleanup() {
  const meId = useTeamMe()?.id;
  useTeamEvents((e) => {
    const p = (e.payload ?? {}) as { space_id?: string; user_id?: string };
    const spaceId = p.space_id || e.space_id;
    if (!spaceId) return;
    if (e.type === 'space:deleted' || (e.type === 'member:removed' && meId && p.user_id === meId)) commentDrafts.clearSpace(spaceId);
  });
}

export function TeamLayout() {
  const { t } = useTranslation('team');
  const navigate = useNavigate();
  const spaceId = useTeamSpaceId();
  const spaces = useTeamSpaces();
  const pins = useTeamPins(spaceId);
  useInboxBanner();
  useCommentDraftCleanup();
  const isMac = window.electronAPI?.platform === 'darwin';

  // 已不在这个团队空间（被移出 / 空间删除）就回 Solo；取列表失败时不动。
  useEffect(() => {
    if (spaces.loaded && !spaces.spaces.some((s) => s.id === spaceId)) {
      navigate('/cc-agent', { replace: true });
    }
  }, [navigate, spaceId, spaces.loaded, spaces.spaces]);

  return (
    <div className="relative flex h-screen bg-content-area text-foreground">
      <aside
        aria-label={t('nav.ariaLabel')}
        className="flex w-[240px] shrink-0 flex-col border-r border-sidebar-border bg-sidebar"
      >
        <div className="flex h-[46px] shrink-0 items-center gap-1 pr-2" style={WINDOW_DRAG_STYLE}>
          <div
            className="flex min-w-0 flex-1 items-center gap-1"
            style={{
              ...WINDOW_NO_DRAG_STYLE,
              marginLeft: isMac ? CHROME_ACTIONS_GEOMETRY.macTrafficLightLeft : CHROME_ACTIONS_GEOMETRY.defaultLeft,
            }}
          >
            <MenuButton />
            <ModeSwitcher current={teamMode(spaceId)} state={spaces} />
          </div>
        </div>

        <div className="shrink-0 px-2 pb-2">
          <TeamSearch
            spaceId={spaceId}
            pages={[...TEAM_NAV.flatMap((g) => g.items), ...TEAM_NAV_FOOTER]}
            spaces={spaces.spaces}
            unread={spaces.unread}
          />
        </div>

        <nav className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-2 pb-2">
          {TEAM_NAV.map(({ group, items }, index) => (
            <div key={group ?? 'personal'}>
              {group && <div className="px-3 pb-1 text-12 font-medium text-muted-foreground">{t(`nav.groups.${group}`)}</div>}
              <div className="space-y-0.5">
                {items.map((item) => (
                  <NavRow
                    key={item.page}
                    to={teamPath(spaceId, item.page)}
                    icon={item.icon}
                    label={t(`nav.${item.label}`)}
                    count={item.page === 'inbox' ? spaces.unread[spaceId] : undefined}
                  />
                ))}
              </div>
              {index === 0 && pins.length > 0 && (
                <div className="mt-4">
                  <div className="px-3 pb-1 text-12 font-medium text-muted-foreground">{t('nav.groups.pinned')}</div>
                  <div className="space-y-0.5">
                    {pins.map((pin) => (
                      <NavRow
                        key={pin.id}
                        to={teamPath(spaceId, pinPath(pin))}
                        icon={Pin}
                        label={pin.title || pin.item_id}
                      />
                    ))}
                  </div>
                </div>
              )}
            </div>
          ))}
        </nav>

        <div className="space-y-0.5 border-t border-sidebar-border p-2">
          {TEAM_NAV_FOOTER.map((item) => (
            <NavRow key={item.page} to={teamPath(spaceId, item.page)} icon={item.icon} label={t(`nav.${item.label}`)} />
          ))}
        </div>
      </aside>

      <main className="flex min-w-0 flex-1 overflow-hidden">
        <Outlet />
      </main>

      {!isMac && (
        <div className="absolute right-0 top-0 z-50 flex h-[46px] items-center pr-2" style={WINDOW_NO_DRAG_STYLE}>
          <WindowControls />
        </div>
      )}
    </div>
  );
}

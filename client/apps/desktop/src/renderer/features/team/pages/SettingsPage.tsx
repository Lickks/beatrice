/**
 * 团队空间设置：`?tab=` 分区，每个分区一个文件（pages/settings/*），各项只改自己的分区文件。
 * 左侧导航照 Multica 分组，竖排时的顺序是 个人 → 团队空间 → 任务与工作流 → 连接：「个人」组头是你的头像和名字，
 * 「团队空间」组头是空间头像和名字；每项带 Solo 设置导航同款线性图标；顶部有搜索框（settings/SettingsSearch），
 * 选中结果切到对应分区，分区里带 `data-settings-anchor` 的那一行滚进视野并闪一下。
 * 只有所有者 / 管理员能改的分区（ADMIN_ONLY_TABS），普通成员在左栏看到锁，页内顶部是「你只能查看此页」提示卡（ReadOnlyNotice）。
 * 断点照 Multica settings-page：窗口 ≥768 一直是左侧竖排导航（带分组小标题，当前项滚进可视区），
 * 窄于 768 时导航换成搜索框下面一个按分组排的下拉（SETTINGS_GROUPS 的顺序）。所有分区共用一个居中的内容宽度，顶部是分区大标题 + 范围徽标，描述和小节由 settings/SettingsLayout 统一，
 * 分区内的小节标题用 Solo 设置的分区标题样式（SETTINGS_SECTION_TITLE_CLASS）。
 */
import {
  AlarmClock,
  Bell,
  Boxes,
  FolderGit2,
  ListPlus,
  Lock,
  MessageSquare,
  MousePointerClick,
  Server,
  Settings2,
  Tags,
  UserRound,
  Users,
  Workflow,
  RefreshCw,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useRef, useState, type ComponentType } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';

import { SelectField } from '@/components/ui/select';
import { useAuth } from '@/contexts/AuthContext';
import { cn } from '@/lib/utils';

import { TeamTip } from '../components/TeamTip';
import { NAV_ROW_ACTIVE_CLASS, NAV_ROW_CLASS, SpaceAvatar, UserAvatar } from '../NavBits';
import { TeamPage } from '../components/TeamPage';
import { useTeamSpaceId } from '../nav';
import { useSpace } from '../spaces/useSpace';
import { canManageSpace } from '../templates/model';
import { useNarrowWindow } from '../useNarrowWindow';
import { useTeamMe } from '../useTeamMe';
import { CodeSettings } from './settings/CodeSettings';
import { CommentsSettings } from './settings/CommentsSettings';
import { GeneralSettings } from './settings/GeneralSettings';
import { LabelsSettings } from './settings/LabelsSettings';
import { McpSettings } from './settings/McpSettings';
import { MembersSettings } from './settings/MembersSettings';
import { NotificationsSettings } from './settings/NotificationsSettings';
import { PreferencesSettings } from './settings/PreferencesSettings';
import { ProfileSettings } from './settings/ProfileSettings';
import { PropertiesSettings } from './settings/PropertiesSettings';
import { QuickActionsSettings } from './settings/QuickActionsSettings';
import { ReadOnlyNotice } from './settings/ReadOnlyNotice';
import { SettingsScopeBadge, type SettingsScope } from './settings/SettingsLayout';
import { SettingsSearch } from './settings/SettingsSearch';
import { TemplatesSettings } from './settings/TemplatesSettings';
import { WakeupsSettings } from './settings/WakeupsSettings';
import { WorkflowsSettings } from './settings/WorkflowsSettings';
import { RunSettings } from './settings/RunSettings';
import type { SettingsSearchDoc } from './settings/searchIndex';

interface SettingsTab {
  id: string;
  icon: LucideIcon;
  Component: ComponentType;
}

export const SETTINGS_GROUPS: { id: string; tabs: SettingsTab[] }[] = [
  {
    id: 'workspace',
    tabs: [
      { id: 'general', icon: Settings2, Component: GeneralSettings },
      { id: 'members', icon: Users, Component: MembersSettings },
      { id: 'templates', icon: Boxes, Component: TemplatesSettings },
    ],
  },
  {
    id: 'issues',
    tabs: [
      { id: 'workflows', icon: Workflow, Component: WorkflowsSettings },
      { id: 'wakeups', icon: AlarmClock, Component: WakeupsSettings },
      { id: 'labels', icon: Tags, Component: LabelsSettings },
      { id: 'properties', icon: ListPlus, Component: PropertiesSettings },
      { id: 'quick-actions', icon: Zap, Component: QuickActionsSettings },
    ],
  },
  {
    id: 'personal',
    tabs: [
      { id: 'profile', icon: UserRound, Component: ProfileSettings },
      { id: 'preferences', icon: MousePointerClick, Component: PreferencesSettings },
      { id: 'run', icon: RefreshCw, Component: RunSettings },
      { id: 'notifications', icon: Bell, Component: NotificationsSettings },
      { id: 'comments', icon: MessageSquare, Component: CommentsSettings },
    ],
  },
  {
    id: 'connections',
    tabs: [
      { id: 'code', icon: FolderGit2, Component: CodeSettings },
      { id: 'mcp', icon: Server, Component: McpSettings },
    ],
  },
];

export const SETTINGS_TABS = SETTINGS_GROUPS.flatMap((g) => g.tabs);
const TAB_IDS = SETTINGS_TABS.map((tab) => tab.id);

/** 竖排导航里分组的显示顺序（照 Multica：个人在最上）；窄窗口下拉仍按 SETTINGS_GROUPS */
const NAV_ORDER = ['personal', 'workspace', 'issues', 'connections'];
const NAV_GROUPS = NAV_ORDER.map((id) => SETTINGS_GROUPS.find((g) => g.id === id)!);

/** 只有所有者 / 管理员能改的分区：普通成员左栏打锁、页内顶部给「只读」提示卡 */
const ADMIN_ONLY_TABS = new Set(['general', 'members', 'templates', 'properties', 'code', 'mcp']);

/** 每个分区的设置存在哪：账号 / 这台电脑 / 当前团队空间（页头徽标） */
const TAB_SCOPE: Record<string, SettingsScope> = { profile: 'account', preferences: 'device', comments: 'device' };
const scopeOf = (id: string): SettingsScope => TAB_SCOPE[id] ?? 'space';

export function SettingsPage() {
  const { t } = useTranslation('team');
  const [params, setParams] = useSearchParams();
  // Multica 的 md 断点：窄于 768 才把导航换成下拉
  const narrow = useNarrowWindow('(max-width: 767px)');
  const navRef = useRef<HTMLElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const { user } = useAuth();
  const me = useTeamMe();
  const { space, members } = useSpace(useTeamSpaceId());
  const myName = user?.name || me?.display_name || '';
  // 角色没取到之前不打锁，免得管理员也闪一下
  const readOnly = !!space && !canManageSpace(space.role);
  const admins = members.filter((m) => canManageSpace(m.role)).map((m) => m.display_name || m.username);
  // 搜索选中某一行：n 保证连选同一行也再闪一次
  const [jump, setJump] = useState<{ anchor: string; n: number } | null>(null);
  const active = SETTINGS_TABS.find((tab) => tab.id === params.get('tab')) ?? SETTINGS_TABS[0];
  const select = (id: string) => {
    if (id !== active.id) setParams({ tab: id }, { replace: true });
  };
  const selectResult = (doc: SettingsSearchDoc) => {
    select(doc.tab);
    setJump(doc.anchor ? { anchor: doc.anchor, n: Date.now() } : null);
  };
  // 目标分区刚切过来时行还没渲染（要等数据），最多等 1.5 秒；找到后滚到视野中间，闪 1.6 秒
  useEffect(() => {
    if (!jump) return;
    let raf = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let row: HTMLElement | null | undefined;
    const startedAt = Date.now();
    const find = () => {
      row = contentRef.current?.querySelector<HTMLElement>(`[data-settings-anchor="${jump.anchor}"]`);
      if (row) {
        row.scrollIntoView?.({ block: 'center' });
        row.setAttribute('data-flash', 'true');
        const flashed = row;
        timer = setTimeout(() => flashed.removeAttribute('data-flash'), 1600);
      } else if (Date.now() - startedAt < 1500) {
        raf = requestAnimationFrame(find);
      }
    };
    find();
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(timer);
      row?.removeAttribute('data-flash');
    };
  }, [jump]);
  // 从链接直接打开排在后面的分区（如「代码」）时，导航矮也让当前项露出来
  useEffect(() => {
    navRef.current?.querySelector('[aria-current="page"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [active.id, narrow]);
  const item = (tab: SettingsTab) => {
    const selected = tab.id === active.id;
    return (
      <TeamTip text={readOnly && ADMIN_ONLY_TABS.has(tab.id) ? t('settings.adminOnly') : null}>
        <button
          key={tab.id}
          type="button"
          aria-current={selected ? 'page' : undefined}
          onClick={() => select(tab.id)}
          className={cn(
            // 和左侧主导航同一种行与选中态（选中项悬停不变浅，白字不会看不见）
            NAV_ROW_CLASS,
            selected && NAV_ROW_ACTIVE_CLASS,
          )}
        >
          <tab.icon size={15} strokeWidth={1.8} aria-hidden className="shrink-0" />
          <span className="truncate">{t(`settings.${tab.id}`)}</span>
          {readOnly && ADMIN_ONLY_TABS.has(tab.id) && <Lock size={12} strokeWidth={1.8} aria-hidden className="ml-auto shrink-0 opacity-70" />}
        </button>
      </TeamTip>
    );
  };
  // 「个人」「团队空间」的组头带头像和名字（名字没取到时退回组名）；aria-label 一直是组名
  const groupHeader = (id: string) => {
    const title = t(`settings.groups.${id}`);
    const named = id === 'personal' ? myName : id === 'workspace' ? space?.name : '';
    if (!named) return title;
    return (
      <>
        {id === 'personal' ? <UserAvatar name={myName} avatar={user?.avatar} /> : <SpaceAvatar space={space!} />}
        <span className="min-w-0 truncate text-[var(--text-secondary)]">{named}</span>
        <span className="ml-auto shrink-0">{title}</span>
      </>
    );
  };

  const picker = (
    <SelectField
      ariaLabel={t('nav.settings')}
      value={active.id}
      onValueChange={select}
      className="w-full"
      options={SETTINGS_GROUPS.flatMap((group) =>
        group.tabs.map((tab) => ({ value: tab.id, label: t(`settings.${tab.id}`), group: t(`settings.groups.${group.id}`) })),
      )}
    />
  );

  return (
    <TeamPage title={t('nav.settings')}>
      <div className={cn('flex h-full', narrow && 'flex-col')}>
        {narrow ? (
          <div className="shrink-0 border-b border-[var(--border-default)] px-4 py-3">
            <SettingsSearch tabIds={TAB_IDS} onSelect={selectResult}>
              {picker}
            </SettingsSearch>
          </div>
        ) : (
          <nav ref={navRef} aria-label={t('nav.settings')}
            className="w-52 shrink-0 overflow-y-auto border-r border-[var(--border-default)] p-2">
            <SettingsSearch tabIds={TAB_IDS} onSelect={selectResult}>
              {NAV_GROUPS.map((group) => (
                <div key={group.id} role="group" aria-label={t(`settings.groups.${group.id}`)} className="mb-3 last:mb-0">
                  <div className="flex items-center gap-2 px-3 pb-1 pt-2 text-12 font-medium text-[var(--text-tertiary)]">
                    {groupHeader(group.id)}
                  </div>
                  <div className="flex flex-col gap-0.5">{group.tabs.map((tab) => item(tab))}</div>
                </div>
              ))}
            </SettingsSearch>
          </nav>
        )}
        <div className="min-h-0 min-w-0 flex-1 overflow-auto">
          <div key={active.id} ref={contentRef}
            className="mx-auto w-full max-w-[880px] animate-fade-in px-6 pb-16 pt-6 [&_[data-settings-anchor]]:transition-colors [&_[data-settings-anchor]]:duration-500 [&_[data-flash=true]]:bg-[color-mix(in_srgb,var(--warning-accent)_14%,transparent)]">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
              <h2 className="text-20 font-semibold leading-[1.2] text-[var(--text-primary)]">
                {t(`settings.${active.id}`)}
              </h2>
              <SettingsScopeBadge scope={scopeOf(active.id)} />
            </div>
            {readOnly && ADMIN_ONLY_TABS.has(active.id) && <ReadOnlyNotice names={admins} />}
            <active.Component />
          </div>
        </div>
      </div>
    </TeamPage>
  );
}

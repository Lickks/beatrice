/**
 * 团队空间设置：`?tab=` 分区，每个分区一个文件（pages/settings/*），各项只改自己的分区文件。
 * 左侧导航照 Multica 分组（工作区 / 任务与工作流 / 个人 / 连接），每项带 Solo 设置导航同款线性图标；
 * 切页签前先问当前分区能不能走（「通用」有没保存的修改时问保存 / 放弃，见 settings/leaveGuard）。
 * 断点照 Multica settings-page：窗口 ≥768 一直是左侧竖排导航（带分组小标题，当前项滚进可视区），
 * 窄于 768 时导航换成顶部一个按分组排的下拉。所有分区共用一个居中的内容宽度，顶部是分区大标题，
 * 分区内的小节标题用 Solo 设置的分区标题样式（SETTINGS_SECTION_TITLE_CLASS）。
 */
import {
  AlarmClock,
  Bell,
  Boxes,
  FolderGit2,
  ListPlus,
  MessageSquare,
  MousePointerClick,
  Server,
  Settings2,
  Tags,
  UserRound,
  Users,
  Workflow,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useRef, type ComponentType } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';

import { cn } from '@/lib/utils';

import { NAV_ROW_ACTIVE_CLASS, NAV_ROW_CLASS } from '../NavBits';
import { TeamPage } from '../components/TeamPage';
import { useNarrowWindow } from '../useNarrowWindow';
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
import { TemplatesSettings } from './settings/TemplatesSettings';
import { WakeupsSettings } from './settings/WakeupsSettings';
import { SettingsLeaveGuardContext, type LeaveGuard } from './settings/leaveGuard';
import { WorkflowsSettings } from './settings/WorkflowsSettings';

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

export function SettingsPage() {
  const { t } = useTranslation('team');
  const [params, setParams] = useSearchParams();
  // Multica 的 md 断点：窄于 768 才把导航换成下拉
  const narrow = useNarrowWindow('(max-width: 767px)');
  const navRef = useRef<HTMLElement>(null);
  const active = SETTINGS_TABS.find((tab) => tab.id === params.get('tab')) ?? SETTINGS_TABS[0];
  // 分区有没保存的修改时先问（「通用」登记的 leave guard），选了继续编辑就不切
  const guard = useRef<LeaveGuard | null>(null);
  const select = async (id: string) => {
    if (id === active.id || (guard.current && !(await guard.current()))) return;
    setParams({ tab: id }, { replace: true });
  };
  // 从链接直接打开排在后面的分区（如「代码」）时，导航矮也让当前项露出来
  useEffect(() => {
    navRef.current?.querySelector('[aria-current="page"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [active.id, narrow]);
  const item = (tab: SettingsTab) => {
    const selected = tab.id === active.id;
    return (
      <button
        key={tab.id}
        type="button"
        aria-current={selected ? 'page' : undefined}
        onClick={() => void select(tab.id)}
        className={cn(
          // 和左侧主导航同一种行与选中态（选中项悬停不变浅，白字不会看不见）
          NAV_ROW_CLASS,
          selected && NAV_ROW_ACTIVE_CLASS,
        )}
      >
        <tab.icon size={15} strokeWidth={1.8} aria-hidden className="shrink-0" />
        <span className="truncate">{t(`settings.${tab.id}`)}</span>
      </button>
    );
  };

  return (
    <TeamPage title={t('nav.settings')}>
      <div className={cn('flex h-full', narrow && 'flex-col')}>
        {narrow ? (
          <div className="shrink-0 border-b border-[var(--border-default)] px-4 py-3">
            <select
              aria-label={t('nav.settings')}
              value={active.id}
              onChange={(e) => void select(e.target.value)}
              className="h-9 w-full rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 text-14 text-[var(--text-primary)]"
            >
              {SETTINGS_GROUPS.map((group) => (
                <optgroup key={group.id} label={t(`settings.groups.${group.id}`)}>
                  {group.tabs.map((tab) => (
                    <option key={tab.id} value={tab.id}>
                      {t(`settings.${tab.id}`)}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </div>
        ) : (
          <nav ref={navRef} aria-label={t('nav.settings')}
            className="w-52 shrink-0 overflow-y-auto border-r border-[var(--border-default)] p-2">
            {SETTINGS_GROUPS.map((group) => (
              <div key={group.id} role="group" aria-label={t(`settings.groups.${group.id}`)} className="mb-3 last:mb-0">
                <div className="px-3 pb-1 pt-2 text-12 font-medium text-[var(--text-tertiary)]">
                  {t(`settings.groups.${group.id}`)}
                </div>
                <div className="flex flex-col gap-0.5">{group.tabs.map((tab) => item(tab))}</div>
              </div>
            ))}
          </nav>
        )}
        <div className="min-h-0 min-w-0 flex-1 overflow-auto">
          <div key={active.id} className="mx-auto w-full max-w-[880px] animate-fade-in px-6 pb-16 pt-6">
            <h2 className="mb-5 text-20 font-semibold leading-[1.2] text-[var(--text-primary)]">
              {t(`settings.${active.id}`)}
            </h2>
            <SettingsLeaveGuardContext.Provider value={guard}>
              <active.Component />
            </SettingsLeaveGuardContext.Provider>
          </div>
        </div>
      </div>
    </TeamPage>
  );
}

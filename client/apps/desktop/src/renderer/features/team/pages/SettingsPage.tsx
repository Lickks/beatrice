/**
 * 团队空间设置：`?tab=` 分区，每个分区一个文件（pages/settings/*），各项只改自己的分区文件。
 * 左侧导航照 Multica 分组（工作区 / 任务与工作流 / 个人 / 连接），每项带 Solo 设置导航同款线性图标；
 * 切页签前先问当前分区能不能走（「通用」有没保存的修改时问保存 / 放弃，见 settings/leaveGuard）。
 * 窗口窄时导航收成顶部横向页签：竖向滚轮也能横着滚，放不下时两端渐隐并出「‹ ›」（同任务看板的横向滚动提示），
 * 当前页签总滚到渐隐和箭头以内。所有分区共用一个居中的内容宽度，顶部是分区大标题，
 * 分区内的小节标题用 Solo 设置的分区标题样式（SETTINGS_SECTION_TITLE_CLASS）。
 */
import {
  AlarmClock,
  Bell,
  Boxes,
  FolderGit2,
  ListPlus,
  Settings2,
  Tags,
  Users,
  Workflow,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useRef, type ComponentType, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';

import { cn } from '@/lib/utils';

import { NAV_ROW_ACTIVE_CLASS, NAV_ROW_CLASS } from '../NavBits';
import { TeamPage } from '../components/TeamPage';
import { useScrollEdges } from '../issues/IssueViews';
import { useNarrowWindow } from '../useNarrowWindow';
import { CodeSettings } from './settings/CodeSettings';
import { GeneralSettings } from './settings/GeneralSettings';
import { LabelsSettings } from './settings/LabelsSettings';
import { MembersSettings } from './settings/MembersSettings';
import { NotificationsSettings } from './settings/NotificationsSettings';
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
  { id: 'personal', tabs: [{ id: 'notifications', icon: Bell, Component: NotificationsSettings }] },
  { id: 'connections', tabs: [{ id: 'code', icon: FolderGit2, Component: CodeSettings }] },
];

export const SETTINGS_TABS = SETTINGS_GROUPS.flatMap((g) => g.tabs);

export function SettingsPage() {
  const { t } = useTranslation('team');
  const [params, setParams] = useSearchParams();
  const narrow = useNarrowWindow();
  const active = SETTINGS_TABS.find((tab) => tab.id === params.get('tab')) ?? SETTINGS_TABS[0];
  // 分区有没保存的修改时先问（「通用」登记的 leave guard），选了继续编辑就不切
  const guard = useRef<LeaveGuard | null>(null);
  const select = async (id: string) => {
    if (id === active.id || (guard.current && !(await guard.current()))) return;
    setParams({ tab: id }, { replace: true });
  };
  const item = (tab: SettingsTab, compact = false) => {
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
          compact && 'w-auto shrink-0 whitespace-nowrap',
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
          <TabStrip label={t('nav.settings')} activeId={active.id}>{SETTINGS_TABS.map((tab) => item(tab, true))}</TabStrip>
        ) : (
          <nav aria-label={t('nav.settings')}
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

/** 窄窗口顶部那一排页签：竖向滚轮横着滚，两端渐隐 +「‹ ›」，当前页签滚进可视区。 */
function TabStrip({ label, activeId, children }: { label: string; activeId: string; children: ReactNode }) {
  const strip = useRef<HTMLElement>(null);
  // 不报「还有哪几项」（那段文案说的是看板的列），「›」只写「向右滚动」
  const edges = useScrollEdges(strip, [], '[data-settings-hidden-tab]');
  useEffect(() => {
    const el = strip.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.shiftKey || e.deltaX !== 0 || el.scrollWidth <= el.clientWidth) return;
      e.preventDefault();
      el.scrollLeft += e.deltaY;
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);
  // 从链接直接打开「代码」这类排在后面的页签时，它在最右边，滚过去。nav 的 scroll-padding 等于两端渐隐的宽度
  // （useScrollEdges 的 EDGE + FADE = 88px），滚完当前页签整个落在渐隐和「‹ ›」以内，不会只露出图标
  useEffect(() => {
    strip.current?.querySelector('[aria-current="page"]')?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' });
  }, [activeId]);
  return (
    <div className="relative shrink-0 border-b border-[var(--border-default)]">
      <nav ref={strip} aria-label={label} style={edges.style}
        className="flex scroll-px-[88px] gap-1 overflow-x-auto px-4 py-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {children}
      </nav>
      {edges.overlay}
    </div>
  );
}

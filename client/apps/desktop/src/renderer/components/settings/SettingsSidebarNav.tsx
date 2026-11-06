import type { SettingsSearchContext } from './settingsSearchTypes';
import type { ComponentType } from 'react';
import { useTranslation } from 'react-i18next';
import type { LucideProps } from 'lucide-react';
import {
  Boxes,
  ChartColumn,
  CircleDollarSign,
  CircleHelp,
  FileUp,
  Info,
  Keyboard,
  KeyRound,
  Link2,
  MessageCircle,
  Mic,
  MonitorCog,
  MonitorSmartphone,
  Palette,
  Settings2,
  Sparkles,
  UserRound,
  Wrench,
} from 'lucide-react';

import { cn } from '@/lib/utils';
import { TAB_LABEL_KEY, type SettingsTab } from '@/lib/tabLabels';
import { SettingsSearchBox, type ExtraSettingsSearch } from './SettingsSearchBox';

export const NAV_ITEM_CLASS = 'flex h-9 items-center gap-2.5 rounded-full px-3 text-sm transition-colors';
export const NAV_ITEM_IDLE_CLASS =
  'border border-transparent text-[var(--settings-menu-text)] hover:bg-sidebar-item-hover';
export const NAV_ITEM_ACTIVE_CLASS =
  'border border-[var(--sidebar-item-active-border)] bg-sidebar-item-active font-medium text-[var(--sidebar-item-active-foreground)]';

const TAB_ICON: Record<SettingsTab, ComponentType<LucideProps>> = {
  general: Settings2,
  appearance: Palette,
  billing: CircleDollarSign,
  usage: ChartColumn,
  personalization: Sparkles,
  providers: Boxes,
  'api-keys': KeyRound,
  'voice-input': Mic,
  shortcuts: Keyboard,
  import: FileUp,
  connections: Link2,
  'remote-control': MonitorSmartphone,
  tina: UserRound,
  'builtin-tools': Wrench,
  'computer-use': MonitorCog,
  'im-bot': MessageCircle,
  help: CircleHelp,
  about: Info,
};

interface SettingsSidebarNavProps {
  tabIds: readonly SettingsTab[];
  searchContext?: SettingsSearchContext;
  /** 选的是团队空间的分区时为 null */
  activeTab: SettingsTab | null;
  onSelectTab: (tab: SettingsTab) => void;
  onSelectSearchResult?: (result: { tab: SettingsTab; sectionId: string }) => void;
  extraSearch?: ExtraSettingsSearch;
  /** 有团队空间那一块时，应用设置这一组的组头 */
  groupLabel?: string;
}

/** 设置页左侧导航：顶部是设置搜索框，下面每项是面板内 tab，带对应的 lucide 图标。 */
export function SettingsSidebarNav({
  tabIds,
  searchContext,
  activeTab,
  onSelectTab,
  onSelectSearchResult,
  extraSearch,
  groupLabel,
}: SettingsSidebarNavProps) {
  const { t } = useTranslation();

  return (
    <>
      <SettingsSearchBox visibleTabIds={tabIds} searchContext={searchContext} onSelect={onSelectSearchResult} extra={extraSearch} />
      {groupLabel && <div aria-hidden className="px-3 pb-1 text-12 font-medium text-[var(--text-tertiary)]">{groupLabel}</div>}
      <nav role="tablist" aria-label={groupLabel ?? t('settings.title')} className="flex flex-col gap-0.5">
        {tabIds.map((tabId) => {
          const selected = activeTab === tabId;
          const Icon = TAB_ICON[tabId];
          return (
            <button
              key={tabId}
              id={`settings-tab-${tabId}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`settings-panel-${tabId}`}
              onClick={() => onSelectTab(tabId)}
              className={cn(NAV_ITEM_CLASS, selected ? NAV_ITEM_ACTIVE_CLASS : NAV_ITEM_IDLE_CLASS)}
            >
              <Icon
                size={15}
                strokeWidth={1.8}
                aria-hidden="true"
                className={cn(
                  'shrink-0',
                  selected
                    ? 'text-sidebar-item-active-foreground'
                    : 'text-[var(--settings-menu-text)]',
                )}
              />
              <span className="leading-none">{t(TAB_LABEL_KEY[tabId])}</span>
            </button>
          );
        })}
      </nav>
    </>
  );
}

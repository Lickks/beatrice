/**
 * 团队空间设置：`?tab=` 分区，每个分区一个文件（pages/settings/*），各项只改自己的分区文件。
 */
import type { ComponentType } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';

import { cn } from '@/lib/utils';

import { TeamPage } from '../components/TeamPage';
import { CodeSettings } from './settings/CodeSettings';
import { GeneralSettings } from './settings/GeneralSettings';
import { LabelsSettings } from './settings/LabelsSettings';
import { MembersSettings } from './settings/MembersSettings';
import { NotificationsSettings } from './settings/NotificationsSettings';
import { PropertiesSettings } from './settings/PropertiesSettings';
import { QuickActionsSettings } from './settings/QuickActionsSettings';
import { WakeupsSettings } from './settings/WakeupsSettings';
import { WorkflowsSettings } from './settings/WorkflowsSettings';

export const SETTINGS_TABS: { id: string; Component: ComponentType }[] = [
  { id: 'general', Component: GeneralSettings },
  { id: 'members', Component: MembersSettings },
  { id: 'labels', Component: LabelsSettings },
  { id: 'properties', Component: PropertiesSettings },
  { id: 'workflows', Component: WorkflowsSettings },
  { id: 'quick-actions', Component: QuickActionsSettings },
  { id: 'wakeups', Component: WakeupsSettings },
  { id: 'notifications', Component: NotificationsSettings },
  { id: 'code', Component: CodeSettings },
];

export function SettingsPage() {
  const { t } = useTranslation('team');
  const [params, setParams] = useSearchParams();
  const active = SETTINGS_TABS.find((tab) => tab.id === params.get('tab')) ?? SETTINGS_TABS[0];
  return (
    <TeamPage title={t('nav.settings')}>
      <div className="flex h-full">
        <nav className="w-48 shrink-0 space-y-0.5 border-r border-[var(--border-default)] p-2">
          {SETTINGS_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setParams({ tab: tab.id }, { replace: true })}
              className={cn(
                'flex h-8 w-full items-center rounded-md px-3 text-sm transition-colors hover:bg-sidebar-item-hover',
                tab.id === active.id && 'bg-sidebar-item-active font-medium text-sidebar-item-active-foreground',
              )}
            >
              {t(`settings.${tab.id}`)}
            </button>
          ))}
        </nav>
        <div className="min-w-0 flex-1 overflow-auto">
          <active.Component />
        </div>
      </div>
    </TeamPage>
  );
}

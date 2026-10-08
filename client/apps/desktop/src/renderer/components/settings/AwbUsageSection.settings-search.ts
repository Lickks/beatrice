import { isAwbProductModeEnabled } from '../../../shared/awbProductMode';
import type { SettingsSearchModule } from './settingsSearchTypes';

/** AWB 产品模式计费页换成的个人模型用量统计；静态元数据，不挂载组件、不走 IPC。 */
export default {
  id: 'awb-usage',
  order: 4,
  entries: [
    { id: 'billing.awbUsage', isVisible: () => isAwbProductModeEnabled(), fallbackTargetId: 'settings-panel-billing', tab: 'billing', targetId: 'settings-search-awb-usage', titleKey: 'awbUsage.page.title', sectionKey: 'settings.tabs.billing', aliases: ['usage', 'tokens', '用量', '使用统计'] },
  ],
} satisfies SettingsSearchModule;

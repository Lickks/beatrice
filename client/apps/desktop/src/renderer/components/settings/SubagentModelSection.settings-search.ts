import { isAwbProductModeEnabled } from '../../../shared/awbProductMode';
import type { SettingsSearchModule } from './settingsSearchTypes';

/** Search entries owned by SubagentModelSection. */
export default {
  id: 'SubagentModelSection',
  order: 30,
  entries: [
    { id: 'settings.subagentModels.smartRouting.label', isVisible: () => isAwbProductModeEnabled(), tab: 'personalization', targetId: 'settings-search-target-personalization-subagents', titleKey: 'settings.subagentModels.smartRouting.label', sectionKey: 'settings.sections.subagentModels' },

  ],
} satisfies SettingsSearchModule;

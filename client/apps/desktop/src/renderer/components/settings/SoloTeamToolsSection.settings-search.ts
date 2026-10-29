import { isAwbProductModeEnabled } from '../../../shared/awbProductMode';
import type { SettingsSearchModule } from './settingsSearchTypes';

/** Search entries owned by SoloTeamToolsSection. */
export default {
  id: 'SoloTeamToolsSection',
  order: 35,
  entries: [
    { id: 'settings.soloTeamTools.label', isVisible: () => isAwbProductModeEnabled(), fallbackTargetId: 'settings-search-target-personalization-solo-team-tools', tab: 'personalization', targetId: 'settings-search-target-personalization-solo-team-tools', titleKey: 'settings.soloTeamTools.label', sectionKey: 'settings.sections.soloTeamTools' },
  ],
} satisfies SettingsSearchModule;

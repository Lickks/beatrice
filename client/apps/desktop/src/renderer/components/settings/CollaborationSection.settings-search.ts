import { isAwbProductModeEnabled } from '../../../shared/awbProductMode';
import type { SettingsSearchModule } from './settingsSearchTypes';

/** Search entries owned by CollaborationSection. */
export default {
  id: 'CollaborationSection',
  order: 30,
  entries: [
    { id: 'settings.collaboration.workerSoftLimit', isVisible: () => !isAwbProductModeEnabled(), fallbackTargetId: 'settings-collaboration', tab: 'general', targetId: 'settings-search-settings-collaboration-workerSoftLimit', titleKey: 'settings.collaboration.workerSoftLimit', sectionKey: 'settings.sections.collaboration', descriptionKey: 'settings.collaboration.workerSoftLimitHint' },
    { id: 'settings.collaboration.workerHardLimit', isVisible: () => !isAwbProductModeEnabled(), fallbackTargetId: 'settings-collaboration', tab: 'general', targetId: 'settings-search-settings-collaboration-workerHardLimit', titleKey: 'settings.collaboration.workerHardLimit', sectionKey: 'settings.sections.collaboration', descriptionKey: 'settings.collaboration.workerHardLimitHint' },
    { id: 'settings.collaboration.idleRelease', isVisible: () => !isAwbProductModeEnabled(), fallbackTargetId: 'settings-collaboration', tab: 'general', targetId: 'settings-search-settings-collaboration-idleRelease', titleKey: 'settings.collaboration.idleRelease', sectionKey: 'settings.sections.collaboration', descriptionKey: 'settings.collaboration.idleReleaseHint' },

  ],
} satisfies SettingsSearchModule;

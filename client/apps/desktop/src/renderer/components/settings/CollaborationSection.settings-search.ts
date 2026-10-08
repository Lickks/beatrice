import { isAwbProductModeEnabled } from '../../../shared/awbProductMode';
import type { SettingsSearchModule } from './settingsSearchTypes';

/** Search entries owned by CollaborationSection. */
export default {
  id: 'CollaborationSection',
  order: 30,
  entries: [
    { id: 'settings.collaboration.workerSoftLimit', isVisible: () => !isAwbProductModeEnabled(), tab: 'general', targetId: 'settings-collaboration', titleKey: 'settings.collaboration.workerSoftLimit', sectionKey: 'settings.sections.collaboration', descriptionKey: 'settings.collaboration.workerSoftLimitHint' },
    { id: 'settings.collaboration.workerHardLimit', isVisible: () => !isAwbProductModeEnabled(), tab: 'general', targetId: 'settings-collaboration', titleKey: 'settings.collaboration.workerHardLimit', sectionKey: 'settings.sections.collaboration', descriptionKey: 'settings.collaboration.workerHardLimitHint' },
    { id: 'settings.collaboration.idleRelease', isVisible: () => !isAwbProductModeEnabled(), tab: 'general', targetId: 'settings-collaboration', titleKey: 'settings.collaboration.idleRelease', sectionKey: 'settings.sections.collaboration', descriptionKey: 'settings.collaboration.idleReleaseHint' },

  ],
} satisfies SettingsSearchModule;

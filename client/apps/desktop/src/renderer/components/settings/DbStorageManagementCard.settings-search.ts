import type { SettingsSearchModule } from './settingsSearchTypes';

/** 「存储」页本机数据库占用；静态元数据，不挂载组件、不走 IPC。 */
export default {
  id: 'storage',
  order: 18,
  entries: [
    { id: 'storage', tab: 'storage', targetId: 'settings-panel-storage', titleKey: 'settings.tabs.storage', sectionKey: 'settings.tabs.storage' },
    { id: 'storage.database', fallbackTargetId: 'settings-panel-storage', tab: 'storage', targetId: 'settings-storage-section', titleKey: 'settings.dbStorage.title', sectionKey: 'settings.tabs.storage', descriptionKey: 'settings.dbStorage.description', aliases: ['database', 'SQLite', '数据库'] },
  ],
} satisfies SettingsSearchModule;

// Modified by the Beatrice project.
import type { SettingsSearchModule } from './settingsSearchTypes';

export default {
  id: 'AgentIslandSection',
  order: 70,
  entries: [{
    id: 'settings.tabs.agentIsland',
    tab: 'agent-island',
    targetId: 'settings-panel-agent-island',
    titleKey: 'settings.tabs.agentIsland',
    sectionKey: 'settings.sections.agentIsland',
    isVisible: ({ platform }) => platform === 'darwin',
  }],
} satisfies SettingsSearchModule;

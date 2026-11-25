import { useMemo, useState } from 'react';

import type { UseSidebarFilterReturn } from './useSidebarFilter';
import {
  gcProjectsAgainstActive,
  loadLastActivity,
  loadProjects,
  loadVendor,
  nextProjectsAfterToggle,
  persistLastActivity,
  persistProjects,
  persistVendor,
} from './helpers/sidebarFilterCore';

export function useInboxFilter(owner: string | null, filter: UseSidebarFilterReturn) {
  const vendorKey = `cc-agent.solo-inbox.filter.vendor:${owner}`;
  const activityKey = `cc-agent.solo-inbox.filter.lastActivity:${owner}`;
  const projectsKey = 'cc-agent.solo-inbox.filter.projects';
  const [projects, setProjects] = useState(() => loadProjects(owner, projectsKey));
  const [vendor, setVendor] = useState(() => loadVendor(vendorKey));
  const [lastActivity, setLastActivity] = useState(() => loadLastActivity(activityKey));
  const projectsAsSet = useMemo(() => projects === 'all' ? null : new Set(projects), [projects]);
  const isSessionContentFiltered = projects !== 'all' || vendor !== 'all' || lastActivity !== 'all';

  const updateProjects = (next: ReturnType<typeof loadProjects>) => {
    setProjects(next);
    persistProjects(next, owner, projectsKey);
  };
  const updateVendor = (next: ReturnType<typeof loadVendor>) => {
    setVendor(next);
    persistVendor(next, vendorKey);
  };
  const updateActivity = (next: ReturnType<typeof loadLastActivity>) => {
    setLastActivity(next);
    persistLastActivity(next, activityKey);
  };
  return {
    ...filter,
    status: 'all',
    projects, projectsAsSet, vendor, lastActivity,
    isSessionContentFiltered,
    isFilterActive: isSessionContentFiltered,
    setProjectsAll: () => updateProjects('all'),
    toggleProject: (key) => updateProjects(nextProjectsAfterToggle(projects, key, window.electronAPI.platform)),
    setVendor: updateVendor,
    setLastActivity: updateActivity,
    resetContentFilters: () => {
      updateProjects('all');
      updateVendor('all');
      updateActivity('all');
    },
    gc: (keys) => {
      const next = gcProjectsAgainstActive(projects, keys, window.electronAPI.platform);
      if (next !== projects) updateProjects(next);
    },
  } satisfies UseSidebarFilterReturn;
}

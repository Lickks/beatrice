const OWNER_SUFFIXES = [
  ['userPrompt.value', '.'],
  ['memorySettings.makerEnabled', '.'],
  ['memorySettings.makerLegacyMigrationV1', '.'],
  ['chatEmbedding.settings', '.'],
  ['xdt:modelVisibilityPrefs:v1.owner', '.'],
  ['xdt:modelEnginePrefs:v1', ':'],
  ['xdt:modelFavorites:v1', ':'],
  ['xdt:favoriteAnchorMemory:v1', ':'],
  ['cc-agent.sidebar.filter.projects.owner', '.'],
  ['cc-agent.sidebar.filter.manualProjectOrder.owner', '.'],
  ['cc-agent.sidebar.collapsedProjects.owner', '.'],
  ['cc-agent.sidebar.collapsedAutomationGroups.owner', '.'],
  ['cc-agent.sidebar.selectedMachines.owner', '.'],
] as const;

/** Copy saved preferences before the owner-scoped renderer stores hydrate.
 * Retain both the original and any value written after the upgrade. */
export function migrateLegacyAwbRendererPreferences(ownerId: string, exclusive = false): void {
  try {
    const marker = `beatrice:legacy-preferences:${exclusive ? 'complete-v1' : 'v1'}:${ownerId}`;
    if (localStorage.getItem(marker) !== null) return;
    for (const [base, delimiter] of OWNER_SUFFIXES) {
      const target = `${base}${delimiter}${ownerId}`;
      if (localStorage.getItem(target) !== null) continue;
      const previous = localStorage.getItem(`${base}${delimiter}local-v1`);
      if (previous !== null) localStorage.setItem(target, previous);
    }
    if (exclusive) {
      const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i));
      for (const key of keys) {
        if (!key || !/[:.]local-v1$/.test(key) || key.startsWith('beatrice:legacy-preferences:')) continue;
        const target = key.slice(0, -'local-v1'.length) + encodeURIComponent(ownerId);
        if (localStorage.getItem(target) !== null) continue;
        const value = localStorage.getItem(key);
        if (value !== null) localStorage.setItem(target, value);
      }
    }
    localStorage.setItem(marker, 'done');
  } catch {
    // Keep the source and retry on the next owner hydration.
  }
}

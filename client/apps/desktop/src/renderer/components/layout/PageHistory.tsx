import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from 'react';
import { createPath, useLocation, useNavigate, type createHashRouter, type Location } from 'react-router-dom';

interface HistoryEntry {
  key: string;
  path: string;
}

interface NavigationTarget {
  path: string;
  go: () => void;
}

interface PageNavigation {
  back: NavigationTarget | null;
  forward: NavigationTarget | null;
  snapshots: Map<string, unknown> | null;
}

const PageHistoryContext = createContext<PageNavigation>({ back: null, forward: null, snapshots: null });
const MAX_HISTORY_ENTRIES = 100;

type Subscribe = ReturnType<typeof createHashRouter>['subscribe'];

function historyEntry(location: Location): HistoryEntry {
  return { key: location.key, path: createPath(location) };
}

export function PageHistoryProvider({ subscribe, children }: { subscribe: Subscribe; children: ReactNode }) {
  const location = useLocation();
  const navigate = useNavigate();
  const [snapshots] = useState(() => new Map<string, unknown>());
  const [history, setHistory] = useState(() => ({
    entries: [historyEntry(location)],
    index: 0,
  }));

  useLayoutEffect(() => subscribe(({ location: next, historyAction }) => {
    // Observe committed navigations individually: a replace followed by a push
    // in the same click can be rendered by React as a single location change.
    const entry = historyEntry(next);
    setHistory((current) => {
      const { entries, index } = current;
      const active = entries[index];
      if (active.key === entry.key && active.path === entry.path) return current;
      if (historyAction === 'POP') {
        const restored = entries.findIndex((item) => item.key === entry.key && item.path === entry.path);
        return restored < 0 ? { entries: [entry], index: 0 } : { entries, index: restored };
      }
      if (historyAction === 'REPLACE') {
        return { entries: entries.map((item, position) => position === index ? entry : item), index };
      }
      const previous = entries.slice(0, index + 1).slice(-(MAX_HISTORY_ENTRIES - 1));
      return { entries: [...previous, entry], index: previous.length };
    });
  }), [subscribe]);

  function target(direction: -1 | 1): NavigationTarget | null {
    const { entries, index } = history;
    if (entries[index].key !== location.key) return null;
    for (let position = index + direction; entries[position]; position += direction) {
      const { path } = entries[position];
      if (path !== entries[index].path) return { path, go: () => void navigate(position - index) };
    }
    return null;
  }

  return (
    <PageHistoryContext.Provider value={{ back: target(-1), forward: target(1), snapshots }}>
      {children}
    </PageHistoryContext.Provider>
  );
}

export function usePageHistory(): PageNavigation {
  return useContext(PageHistoryContext);
}

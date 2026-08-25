/**
 * Last-turn filter for git review.
 *
 * Agent messages are no longer the diff source; they only provide a set of
 * repo-relative paths touched after the latest user turn.
 *
 * The chat store still has to be watched for new Edit/Write tool_use rows, but
 * streaming tokens must not rebuild the review tree. Snapshot identity stays
 * stable while the path set is unchanged.
 */

import { useCallback, useSyncExternalStore } from 'react';

import { makerChatStore, type ChatMessage } from '@/lib/makerChatStore';
import { collectLastTurnPaths } from '../../lib/lastTurnChangedFiles';

const EMPTY_PATHS: Set<string> = new Set();

interface LastTurnPathSnapshot {
  messages: readonly ChatMessage[];
  repoRoot: string;
  paths: Set<string>;
}

const lastTurnPathCache = new Map<string, LastTurnPathSnapshot>();

export {
  absoluteToWorkdirRelative as absoluteToRepoRelative,
  collectLastTurnPaths,
} from '../../lib/lastTurnChangedFiles';

export function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

function getCachedLastTurnPaths(sessionId: string, repoRoot: string): Set<string> {
  const messages = makerChatStore.getSnapshot(sessionId).messages;
  const cached = lastTurnPathCache.get(sessionId);
  if (cached && cached.messages === messages && cached.repoRoot === repoRoot) {
    return cached.paths;
  }
  const paths = collectLastTurnPaths(messages, repoRoot);
  if (cached && cached.repoRoot === repoRoot && setsEqual(cached.paths, paths)) {
    cached.messages = messages;
    return cached.paths;
  }
  lastTurnPathCache.set(sessionId, { messages, repoRoot, paths });
  return paths;
}

export function useLastTurnFilter(sessionId: string | null, repoRoot: string | null): Set<string> {
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (!sessionId) return () => undefined;
      return makerChatStore.subscribe(sessionId, () => {
        if (!repoRoot) {
          onChange();
          return;
        }
        const prev = lastTurnPathCache.get(sessionId)?.paths;
        const next = getCachedLastTurnPaths(sessionId, repoRoot);
        if (prev !== next) onChange();
      });
    },
    [repoRoot, sessionId],
  );
  const getSnapshot = useCallback((): Set<string> => {
    if (!sessionId || !repoRoot) return EMPTY_PATHS;
    return getCachedLastTurnPaths(sessionId, repoRoot);
  }, [repoRoot, sessionId]);
  return useSyncExternalStore(subscribe, getSnapshot);
}

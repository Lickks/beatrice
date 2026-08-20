/**
 * useGitDecorations — AWB file-tree git status map.
 *
 * Listing stays in useFileTree. This hook only holds the porcelain kind map
 * and refreshes on watch events (debounced), manual refresh, and a slow
 * interval for git-only changes (commit / stage) that do not mutate the tree.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { isAwbRemoteHostId } from '../../../../../shared/awbProfile';
import { onFileTreeEventFor } from '@/lib/fileBrowserTransport';
import { createLogger } from '@/lib/logger';
import {
  rollupFolderKinds,
  statusMapFromFiles,
  type GitDecorationKind,
} from '../lib/gitDecorations';
import { loadGitChangesOnly, saveGitChangesOnly } from '../lib/gitChangesOnlyStore';

const log = createLogger('useGitDecorations');

const WATCH_DEBOUNCE_MS = 500;
const POLL_MS = 15_000;

export interface UseGitDecorationsOptions {
  workdir: string;
  remoteHostId?: string | null;
  deviceId?: string | null;
}

export interface UseGitDecorationsReturn {
  enabled: boolean;
  isGitRepo: boolean;
  statusByPath: ReadonlyMap<string, GitDecorationKind>;
  folderKinds: ReadonlyMap<string, GitDecorationKind>;
  hasChanges: boolean;
  truncated: boolean;
  changesOnly: boolean;
  setChangesOnly: (value: boolean) => void;
  refresh: () => Promise<void>;
}

export function useGitDecorations({
  workdir,
  remoteHostId = null,
  deviceId = null,
}: UseGitDecorationsOptions): UseGitDecorationsReturn {
  const enabled = Boolean(workdir) && isAwbRemoteHostId(remoteHostId) && !deviceId;
  const [isGitRepo, setIsGitRepo] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [files, setFiles] = useState<Array<{ path: string; kind: GitDecorationKind }>>([]);
  const [changesOnly, setChangesOnlyState] = useState(() =>
    enabled ? loadGitChangesOnly(workdir) : false,
  );
  const genRef = useRef(0);

  const setChangesOnly = useCallback(
    (value: boolean) => {
      setChangesOnlyState(value);
      if (workdir) saveGitChangesOnly(workdir, value);
    },
    [workdir],
  );

  const refresh = useCallback(async () => {
    if (!enabled) {
      setIsGitRepo(false);
      setTruncated(false);
      setFiles([]);
      return;
    }
    const gen = ++genRef.current;
    try {
      const result = await window.electronAPI.fileBrowser.gitStatus({
        workdir,
        remoteHostId,
      });
      if (gen !== genRef.current) return;
      setIsGitRepo(Boolean(result?.isGitRepo));
      setTruncated(Boolean(result?.truncated));
      setFiles(Array.isArray(result?.files) ? result.files : []);
    } catch (err) {
      log.warn('gitStatus failed', err);
      if (gen !== genRef.current) return;
      setIsGitRepo(false);
      setTruncated(false);
      setFiles([]);
    }
  }, [enabled, remoteHostId, workdir]);

  useEffect(() => {
    setChangesOnlyState(enabled ? loadGitChangesOnly(workdir) : false);
    setIsGitRepo(false);
    setTruncated(false);
    setFiles([]);
    void refresh();
  }, [enabled, refresh, workdir]);

  useEffect(() => {
    if (!enabled) return;
    let timer: number | null = null;
    const off = onFileTreeEventFor(deviceId, (event) => {
      if (event.workdir !== workdir) return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        void refresh();
      }, WATCH_DEBOUNCE_MS);
    });
    return () => {
      off();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [deviceId, enabled, refresh, workdir]);

  useEffect(() => {
    if (!enabled) return;
    const tick = () => {
      if (document.visibilityState !== 'visible') return;
      void refresh();
    };
    const id = window.setInterval(tick, POLL_MS);
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(id);
      window.removeEventListener('focus', onFocus);
    };
  }, [enabled, refresh]);

  const statusByPath = useMemo(() => statusMapFromFiles(files), [files]);
  const folderKinds = useMemo(() => rollupFolderKinds(statusByPath), [statusByPath]);

  return {
    enabled,
    isGitRepo,
    statusByPath,
    folderKinds,
    hasChanges: statusByPath.size > 0,
    truncated,
    changesOnly: enabled && isGitRepo ? changesOnly : false,
    setChangesOnly,
    refresh,
  };
}

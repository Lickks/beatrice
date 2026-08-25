/**
 * useGitDecorations — AWB file-tree git status map + ignored path set.
 *
 * Listing stays in useFileTree. Porcelain refreshes on watch / focus / 15s poll.
 * check-ignore follows the currently listed rows (ZCode: per expanded directory).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { isAwbRemoteHostId } from '../../../../../shared/awbProfile';
import { onFileTreeEventFor } from '@/lib/fileBrowserTransport';
import { createLogger } from '@/lib/logger';
import {
  ignoredPathSetFromList,
  listedRelPaths,
  rollupFolderKinds,
  statusMapFromFiles,
  type GitDecorationKind,
} from '../lib/gitDecorations';
import { loadGitChangesOnly, saveGitChangesOnly } from '../lib/gitChangesOnlyStore';
import type { DirEntry } from './useFileTree';

const log = createLogger('useGitDecorations');

const WATCH_DEBOUNCE_MS = 500;
const POLL_MS = 15_000;

export interface UseGitDecorationsOptions {
  workdir: string;
  remoteHostId?: string | null;
  deviceId?: string | null;
  entries?: ReadonlyMap<string, readonly DirEntry[]>;
}

export interface UseGitDecorationsReturn {
  enabled: boolean;
  isGitRepo: boolean;
  statusByPath: ReadonlyMap<string, GitDecorationKind>;
  folderKinds: ReadonlyMap<string, GitDecorationKind>;
  ignoredPathSet: ReadonlySet<string>;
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
  entries,
}: UseGitDecorationsOptions): UseGitDecorationsReturn {
  const enabled = Boolean(workdir) && isAwbRemoteHostId(remoteHostId) && !deviceId;
  const [isGitRepo, setIsGitRepo] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [files, setFiles] = useState<Array<{ path: string; kind: GitDecorationKind }>>([]);
  const [ignoredPaths, setIgnoredPaths] = useState<string[]>([]);
  const [changesOnly, setChangesOnlyState] = useState(() =>
    enabled ? loadGitChangesOnly(workdir) : false,
  );
  const statusGenRef = useRef(0);
  const ignoreGenRef = useRef(0);
  const listedKey = useMemo(() => (entries ? listedRelPaths(entries).join('\0') : ''), [entries]);
  const listedPaths = useMemo(
    () => (listedKey ? listedKey.split('\0').filter(Boolean) : []),
    [listedKey],
  );

  const setChangesOnly = useCallback(
    (value: boolean) => {
      setChangesOnlyState(value);
      if (workdir) saveGitChangesOnly(workdir, value);
    },
    [workdir],
  );

  const refreshStatus = useCallback(async () => {
    if (!enabled) {
      setIsGitRepo(false);
      setTruncated(false);
      setFiles([]);
      return;
    }
    const gen = ++statusGenRef.current;
    try {
      const result = await window.electronAPI.fileBrowser.gitStatus({
        workdir,
        remoteHostId,
      });
      if (gen !== statusGenRef.current) return;
      setIsGitRepo(Boolean(result?.isGitRepo));
      setTruncated(Boolean(result?.truncated));
      setFiles(Array.isArray(result?.files) ? result.files : []);
    } catch (err) {
      log.warn('gitStatus failed', err);
      if (gen !== statusGenRef.current) return;
      setIsGitRepo(false);
      setTruncated(false);
      setFiles([]);
    }
  }, [enabled, remoteHostId, workdir]);

  const refreshIgnored = useCallback(async () => {
    if (!enabled) {
      setIgnoredPaths([]);
      return;
    }
    const gen = ++ignoreGenRef.current;
    if (listedPaths.length === 0) {
      setIgnoredPaths([]);
      return;
    }
    try {
      const result = await window.electronAPI.fileBrowser.gitCheckIgnore({
        workdir,
        remoteHostId,
        paths: listedPaths,
      });
      if (gen !== ignoreGenRef.current) return;
      setIgnoredPaths(Array.isArray(result?.paths) ? result.paths : []);
      if (result?.truncated) setTruncated(true);
    } catch (err) {
      log.warn('gitCheckIgnore failed', err);
      if (gen !== ignoreGenRef.current) return;
      setIgnoredPaths([]);
    }
  }, [enabled, listedPaths, remoteHostId, workdir]);

  const refresh = useCallback(async () => {
    await Promise.all([refreshStatus(), refreshIgnored()]);
  }, [refreshIgnored, refreshStatus]);

  useEffect(() => {
    setChangesOnlyState(enabled ? loadGitChangesOnly(workdir) : false);
    setIsGitRepo(false);
    setTruncated(false);
    setFiles([]);
    setIgnoredPaths([]);
  }, [enabled, workdir]);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  useEffect(() => {
    void refreshIgnored();
  }, [refreshIgnored]);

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
  const ignoredPathSet = useMemo(() => ignoredPathSetFromList(ignoredPaths), [ignoredPaths]);

  return {
    enabled,
    isGitRepo,
    statusByPath,
    folderKinds,
    ignoredPathSet,
    hasChanges: statusByPath.size > 0,
    truncated,
    changesOnly: enabled && isGitRepo ? changesOnly : false,
    setChangesOnly,
    refresh,
  };
}

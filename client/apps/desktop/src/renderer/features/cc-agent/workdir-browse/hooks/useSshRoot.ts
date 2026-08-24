/**
 * useSshRoot — which root the file panel is browsing: this session's AWB
 * workspace, or the SSH host the session is bound to.
 *
 * The binding itself lives on the Server (the beatrice_ssh MCP reads it too,
 * so Claude and the tree agree on the machine). Only the user's "which one am
 * I looking at right now" choice is local, and it is per session so switching
 * tabs does not surprise them.
 */

import { useCallback, useEffect, useState } from 'react';

export interface SshTarget {
  host: string;
  cwd?: string;
}

const STORAGE_PREFIX = 'ssh-root:';

function storageKey(sessionId: string): string {
  return `${STORAGE_PREFIX}${sessionId}`;
}

function readPreference(sessionId: string | null): boolean {
  if (!sessionId) return false;
  try {
    return window.localStorage.getItem(storageKey(sessionId)) === 'ssh';
  } catch {
    return false;
  }
}

function writePreference(sessionId: string | null, useSsh: boolean): void {
  if (!sessionId) return;
  try {
    if (useSsh) window.localStorage.setItem(storageKey(sessionId), 'ssh');
    else window.localStorage.removeItem(storageKey(sessionId));
  } catch {
    // Private mode / blocked storage: the choice just won't persist.
  }
}

/** `ssh://web-1/srv/app` for the file-browser and terminal backends. */
export function sshWorkdir(target: SshTarget): string {
  const root = (target.cwd || '/').replace(/\/+$/, '') || '/';
  return `ssh://${target.host}${root.startsWith('/') ? root : `/${root}`}`;
}

export function useSshRoot(sessionId: string | null, workspaceWorkdir: string) {
  const [target, setTarget] = useState<SshTarget | null>(null);
  const [useSsh, setUseSsh] = useState(() => readPreference(sessionId));

  useEffect(() => {
    let cancelled = false;
    if (!sessionId) {
      setTarget(null);
      return;
    }
    void (async () => {
      try {
        const res = (await window.electronAPI.awb.rpc('ssh_target_get', {
          session_id: sessionId,
        })) as { result?: { target?: SshTarget | null }; target?: SshTarget | null } | null;
        const target = res?.result?.target ?? res?.target ?? null;
        if (!cancelled) setTarget(target);
      } catch {
        // No Server / no binding: the switcher simply doesn't appear.
        if (!cancelled) setTarget(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  useEffect(() => {
    setUseSsh(readPreference(sessionId));
  }, [sessionId]);

  const select = useCallback(
    (next: boolean) => {
      setUseSsh(next);
      writePreference(sessionId, next);
    },
    [sessionId],
  );

  // An unbound session has nothing to switch to, so fall back to the workspace
  // rather than leaving the panel pointed at a root that does not exist.
  const active = target && useSsh;
  return {
    target,
    useSsh: Boolean(active),
    select,
    workdir: active ? sshWorkdir(target) : workspaceWorkdir,
  };
}

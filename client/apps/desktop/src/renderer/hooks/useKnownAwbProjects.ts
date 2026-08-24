/**
 * useKnownAwbProjects — every project the user has, independent of whether it
 * currently holds any conversations.
 *
 * The sidebar derives projects from sessions, which means archiving or
 * deleting the last conversation makes a project disappear — and with it the
 * only way to start a new conversation there. Projects should only go away
 * when the user deletes them, so the sidebar needs a list that outlives their
 * sessions:
 *
 *   AWB workspaces  → `workspace_list` on the Server
 *   SSH directories → the `projects` list on each configured host
 *
 * One module-level cache shared by every consumer: `useProjectGroups` is
 * called from half a dozen places, and a per-instance fetch would mean half a
 * dozen identical round trips on every sidebar render.
 */

import { useCallback, useEffect, useState } from 'react';

import { createLogger } from '@/lib/logger';

const log = createLogger('useKnownAwbProjects');

export interface KnownAwbProject {
  /** Session workingDir and file-tree root: `awb://<name>` or `ssh://<host><dir>`. */
  workingDir: string;
  /** Sidebar row label. */
  name: string;
  /** `user@hostname` for SSH projects; null for AWB workspaces. */
  hostLabel: string | null;
  /** Configured host id, for SSH projects. */
  host: string | null;
}

/**
 * The fallback workspace every ensure-path points at. It is plumbing rather
 * than a project the user chose, and the project picker already hides it.
 */
const FALLBACK_WORKSPACE = 'default';

let cache: KnownAwbProject[] = [];
const listeners = new Set<(rows: KnownAwbProject[]) => void>();

function unwrap(res: unknown): unknown {
  return (res as { result?: unknown } | null)?.result ?? res;
}

function parseSshProjects(result: unknown): KnownAwbProject[] {
  const hosts = (result as { hosts?: unknown } | null)?.hosts;
  if (!Array.isArray(hosts)) return [];
  const rows: KnownAwbProject[] = [];
  for (const raw of hosts) {
    const host = String((raw as { id?: unknown })?.id ?? '').trim();
    if (!host) continue;
    const user = String((raw as { user?: unknown })?.user ?? '').trim();
    const hostname = String((raw as { host?: unknown })?.host ?? '').trim();
    const projects = (raw as { projects?: unknown })?.projects;
    if (!Array.isArray(projects)) continue;
    for (const p of projects) {
      const dir = String((p as { dir?: unknown })?.dir ?? '').trim();
      if (!dir.startsWith('/')) continue;
      rows.push({
        workingDir: `ssh://${host}${dir.replace(/\/+$/, '') || '/'}`,
        name: String((p as { name?: unknown })?.name ?? '').trim() || dir,
        hostLabel: user && hostname ? `${user}@${hostname}` : host,
        host,
      });
    }
  }
  return rows;
}

function parseWorkspaces(result: unknown): KnownAwbProject[] {
  const workspaces = (result as { workspaces?: unknown } | null)?.workspaces;
  if (!Array.isArray(workspaces)) return [];
  const rows: KnownAwbProject[] = [];
  for (const raw of workspaces) {
    const name = String((raw as { name?: unknown })?.name ?? '').trim();
    if (!name || name === FALLBACK_WORKSPACE) continue;
    rows.push({ workingDir: `awb://${name}`, name, hostLabel: null, host: null });
  }
  return rows;
}

/** Re-read both sources and notify every mounted hook. */
export async function refreshKnownAwbProjects(): Promise<void> {
  const [workspaces, hosts] = await Promise.all([
    window.electronAPI.awb.rpc('workspace_list').catch((err: unknown) => {
      log.debug('workspace_list failed', { error: String(err) });
      return null;
    }),
    window.electronAPI.awb.rpc('ssh_host_list').catch((err: unknown) => {
      log.debug('ssh_host_list failed', { error: String(err) });
      return null;
    }),
  ]);
  // Not logged in / no Server: no known projects, not an error worth showing.
  cache = [...parseWorkspaces(unwrap(workspaces)), ...parseSshProjects(unwrap(hosts))];
  for (const fn of listeners) fn(cache);
}

export function useKnownAwbProjects(): KnownAwbProject[] {
  const [rows, setRows] = useState<KnownAwbProject[]>(cache);

  const onChange = useCallback((next: KnownAwbProject[]) => setRows(next), []);

  useEffect(() => {
    listeners.add(onChange);
    void refreshKnownAwbProjects();
    return () => {
      listeners.delete(onChange);
    };
  }, [onChange]);

  return rows;
}

/** `ssh://web-1/srv/app` → `{ host: 'web-1', dir: '/srv/app' }`; null otherwise. */
export function parseSshProjectWorkingDir(
  workingDir: string | null | undefined,
): { host: string; dir: string } | null {
  if (!workingDir?.startsWith('ssh://')) return null;
  const rest = workingDir.slice('ssh://'.length);
  const slash = rest.indexOf('/');
  const host = (slash < 0 ? rest : rest.slice(0, slash)).trim();
  if (!host) return null;
  return { host, dir: slash < 0 ? '/' : rest.slice(slash).replace(/\/+$/, '') || '/' };
}

/**
 * useAwbSshProjects — directories on configured SSH hosts that the user opened
 * as sidebar projects.
 *
 * Sidebar projects are normally derived from sessions, so a project with no
 * sessions yet would be invisible. These come from the host inventory instead,
 * which is what lets a directory show up in the sidebar the moment it is added
 * in settings, before any conversation exists.
 */

import { useCallback, useEffect, useState } from 'react';

import { createLogger } from '@/lib/logger';

const log = createLogger('useAwbSshProjects');

export interface AwbSshProjectEntry {
  /** Configured host id. */
  host: string;
  /** `user@hostname`, for the sidebar badge. */
  hostLabel: string;
  dir: string;
  name: string;
  /** `ssh://<host><dir>` — the session workingDir and file-tree root. */
  workingDir: string;
}

let cache: AwbSshProjectEntry[] = [];
const listeners = new Set<(rows: AwbSshProjectEntry[]) => void>();

function parse(result: unknown): AwbSshProjectEntry[] {
  const hosts = (result as { hosts?: unknown } | null)?.hosts;
  if (!Array.isArray(hosts)) return [];
  const rows: AwbSshProjectEntry[] = [];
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
        host,
        hostLabel: user && hostname ? `${user}@${hostname}` : host,
        dir,
        name: String((p as { name?: unknown })?.name ?? '').trim() || dir,
        workingDir: `ssh://${host}${dir.replace(/\/+$/, '') || '/'}`,
      });
    }
  }
  return rows;
}

/** Re-read the inventory and notify every mounted hook. */
export async function refreshAwbSshProjects(): Promise<void> {
  try {
    const res = await window.electronAPI.awb.rpc('ssh_host_list');
    cache = parse((res as { result?: unknown })?.result ?? res);
  } catch (err) {
    // No Server / not logged in: no SSH projects, not an error worth showing.
    log.debug('ssh project list failed', { error: String(err) });
    cache = [];
  }
  for (const fn of listeners) fn(cache);
}

export function useAwbSshProjects(): AwbSshProjectEntry[] {
  const [rows, setRows] = useState<AwbSshProjectEntry[]>(cache);

  const onChange = useCallback((next: AwbSshProjectEntry[]) => setRows(next), []);

  useEffect(() => {
    listeners.add(onChange);
    void refreshAwbSshProjects();
    return () => {
      listeners.delete(onChange);
    };
  }, [onChange]);

  return rows;
}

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
import { sshProjectDisplayName, sshScratchWorkspaceName } from '../../shared/awbProfile';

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
let hookSubscriberCount = 0;
let awbChangeUnsubscribe: (() => void) | null = null;

function subscribeToAwbWorkspaceChanges(): void {
  if (awbChangeUnsubscribe) return;
  const api = window.electronAPI?.awb;
  if (!api?.onChanged) return;
  // workspace_delete / login / logout already broadcast this; one module-level
  // listener is enough even though the sidebar mounts several grouping hooks.
  awbChangeUnsubscribe = api.onChanged(() => {
    void refreshKnownAwbProjects();
  });
}

function unsubscribeFromAwbWorkspaceChanges(): void {
  awbChangeUnsubscribe?.();
  awbChangeUnsubscribe = null;
}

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
        name: sshProjectDisplayName(String((p as { name?: unknown })?.name ?? ''), dir),
        hostLabel: user && hostname ? `${user}@${hostname}` : host,
        host,
      });
    }
  }
  return rows;
}

/**
 * `ssh://host/dir` 项目的 Claude 跑在 Server 为它建的 scratch 工作区里,那个工作区
 * 会出现在 `workspace_list` 里 —— 但它是管道,不是用户建的项目。按 SSH 项目反推出
 * 精确名字来排除,而不是按 `ssh-` 前缀,免得误伤用户自己起名叫 `ssh-xxx` 的工作区。
 */
export function sshScratchWorkspaceNames(sshHostListResult: unknown): Set<string> {
  return new Set(
    parseSshProjects(unwrap(sshHostListResult)).map((p) => sshScratchWorkspaceName(p.workingDir)),
  );
}

function parseWorkspaces(result: unknown, hidden: ReadonlySet<string>): KnownAwbProject[] {
  const workspaces = (result as { workspaces?: unknown } | null)?.workspaces;
  if (!Array.isArray(workspaces)) return [];
  const rows: KnownAwbProject[] = [];
  for (const raw of workspaces) {
    const name = String((raw as { name?: unknown })?.name ?? '').trim();
    if (!name || name === FALLBACK_WORKSPACE || hidden.has(name)) continue;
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
  cache = [
    ...parseWorkspaces(unwrap(workspaces), sshScratchWorkspaceNames(hosts)),
    ...parseSshProjects(unwrap(hosts)),
  ];
  for (const fn of listeners) fn(cache);
}

export function useKnownAwbProjects(): KnownAwbProject[] {
  const [rows, setRows] = useState<KnownAwbProject[]>(cache);

  const onChange = useCallback((next: KnownAwbProject[]) => setRows(next), []);

  useEffect(() => {
    listeners.add(onChange);
    hookSubscriberCount += 1;
    if (hookSubscriberCount === 1) subscribeToAwbWorkspaceChanges();
    void refreshKnownAwbProjects();
    return () => {
      listeners.delete(onChange);
      hookSubscriberCount -= 1;
      if (hookSubscriberCount === 0) unsubscribeFromAwbWorkspaceChanges();
    };
  }, [onChange]);

  return rows;
}

export { parseSshProjectWorkingDir } from '../../shared/awbProfile';

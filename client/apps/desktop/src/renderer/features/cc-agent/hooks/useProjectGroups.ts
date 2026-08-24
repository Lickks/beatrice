/**
 * useProjectGroups — Sidebar 分组数据 hook
 * ---------------------------------------------------------------------------
 * 包 `groupSessions` 纯函数并用 useMemo 锁结果，避免 render 时重复计算。
 *
 * 注：useCCSessions 当前每次 fetch 都返回新数组引用，因此 sessions 引用变化
 * 即触发重算。在 n ≤ 16 的规模下成本可忽略；如需进一步优化，可在
 * useCCSessions 内做 deep-equal 短路（属于上游优化，不在本期范围）。
 */

import { useMemo } from 'react';

import type { Session } from '@/lib/ccAgent.types';
import { AWB_REMOTE_HOST_ID } from '../../../../shared/awbProfile';
import { useKnownAwbProjects } from '@/hooks/useKnownAwbProjects';
import { useRemoteSshHosts } from '@/hooks/useRemoteSshHosts';
import { groupSessions, type ProjectGroupsResult } from '../lib/projectGrouping';
import { resolveRemoteProjectMachineIdentity } from '../lib/remoteProjectIdentity';

export function useProjectGroups(
  sessions: readonly Session[],
  projectAliases?: ReadonlyMap<string, string>,
  includePinnedInProjects: boolean = false,
  /**
   * Keep projects that currently hold no sessions — freshly added ones, and
   * ones whose conversations were all archived or deleted. A project should
   * only leave the sidebar when the user deletes the project itself.
   *
   * Opt-in: the sidebar wants them, conversation search does not — a project
   * with no conversations has nothing to match.
   */
  includeEmptyProjects: boolean = false,
): ProjectGroupsResult {
  const sshHosts = useRemoteSshHosts();
  const knownProjects = useKnownAwbProjects();

  return useMemo(() => {
    const groups = groupSessions(sessions, { projectAliases, includePinnedInProjects });
    const projects = groups.projects.map((project) => ({
      ...project,
      remoteMachineIdentity: resolveRemoteProjectMachineIdentity(project, sshHosts),
    }));

    // Sidebar projects are derived from sessions, so a project whose
    // conversations were archived or deleted — or one that never had any —
    // would vanish, taking with it the only way to start a new conversation
    // there. Add back every known project that produced no group.
    const seen = new Set(projects.map((p) => p.workingDir));
    for (const entry of includeEmptyProjects ? knownProjects : []) {
      if (seen.has(entry.workingDir)) continue;
      projects.push({
        projectKey: entry.workingDir,
        scope: 'remote',
        workingDir: entry.workingDir,
        remoteHostId: AWB_REMOTE_HOST_ID,
        deviceLinkDeviceId: null,
        deviceLinkDeviceName: null,
        deviceLinkConnectionStatus: null,
        remoteMachineIdentity: entry.host
          ? {
              kind: 'ssh',
              label: entry.host,
              detail: entry.hostLabel,
              displayLabel: entry.hostLabel ?? entry.host,
            }
          : null,
        displayName: entry.name,
        segments: 1,
        sessions: [],
        latestActivityAt: '',
      });
    }
    return { ...groups, projects };
  }, [
    sessions,
    projectAliases,
    includePinnedInProjects,
    includeEmptyProjects,
    sshHosts,
    knownProjects,
  ]);
}

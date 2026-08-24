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
import { useAwbSshProjects } from '@/hooks/useAwbSshProjects';
import { useRemoteSshHosts } from '@/hooks/useRemoteSshHosts';
import { groupSessions, type ProjectGroupsResult } from '../lib/projectGrouping';
import { resolveRemoteProjectMachineIdentity } from '../lib/remoteProjectIdentity';

export function useProjectGroups(
  sessions: readonly Session[],
  projectAliases?: ReadonlyMap<string, string>,
  includePinnedInProjects: boolean = false,
  /**
   * Include SSH projects that have no sessions yet. Opt-in: the sidebar's
   * project list wants them, conversation search does not — a project with no
   * conversations has nothing to match.
   */
  includeEmptySshProjects: boolean = false,
): ProjectGroupsResult {
  const sshHosts = useRemoteSshHosts();
  const sshProjects = useAwbSshProjects();

  return useMemo(() => {
    const groups = groupSessions(sessions, { projectAliases, includePinnedInProjects });
    const projects = groups.projects.map((project) => ({
      ...project,
      remoteMachineIdentity: resolveRemoteProjectMachineIdentity(project, sshHosts),
    }));

    // Sidebar projects come from sessions, so a freshly added SSH directory
    // would stay invisible until its first conversation. Add the ones that
    // have no sessions yet as empty rows.
    const known = new Set(projects.map((p) => p.workingDir));
    for (const entry of includeEmptySshProjects ? sshProjects : []) {
      if (known.has(entry.workingDir)) continue;
      projects.push({
        projectKey: entry.workingDir,
        scope: 'remote',
        workingDir: entry.workingDir,
        remoteHostId: AWB_REMOTE_HOST_ID,
        deviceLinkDeviceId: null,
        deviceLinkDeviceName: null,
        deviceLinkConnectionStatus: null,
        remoteMachineIdentity: {
          kind: 'ssh',
          label: entry.host,
          detail: entry.hostLabel,
          displayLabel: entry.hostLabel,
        },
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
    includeEmptySshProjects,
    sshHosts,
    sshProjects,
  ]);
}

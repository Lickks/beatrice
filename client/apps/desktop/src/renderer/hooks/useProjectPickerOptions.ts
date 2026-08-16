import { useMemo } from 'react';

import type { FolderPickerOption } from '@/components/new-chat/FolderPickerPopover';
import { extractDisplayName } from '@/features/cc-agent/lib/projectGrouping';
import { useAwbWorkspaceProjects } from '@/hooks/useAwbWorkspaceProjects';
import { useRecentWorkdirs } from '@/hooks/useRecentWorkdirs';
import { isAwbDefaultWorkdir } from '../../shared/awbProfile';
import { awbRequireRemoteWorkspace } from '../../shared/awbProductMode';

export type ProjectPickerEmptyLabelMode = 'generic' | 'dialogue';

function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
}

/**
 * Shared project picker source for creation surfaces.
 *
 * Non-product: persistent recent_workdirs (independent of live sessions).
 * Product mode (AWB): Server workspace_list → awb://<name> rows. AWB projects
 * are excluded from recent_workdirs (remote paths have no host column), so the
 * dropdown must not depend on that table or it always shows "暂无项目".
 */
export function useProjectPickerOptions(): FolderPickerOption[] {
  const productMode = awbRequireRemoteWorkspace();
  const { entries } = useRecentWorkdirs();
  // Always call the hook (rules of hooks); it no-ops when product mode is off.
  const { projects: awbProjects } = useAwbWorkspaceProjects(productMode);

  return useMemo<FolderPickerOption[]>(() => {
    if (productMode) {
      // `default` is the product dialogue workspace, not a selectable project.
      return awbProjects.filter((project) => !isAwbDefaultWorkdir(project.path));
    }
    const posixAll = entries.map((entry) => toPosixPath(entry.path));
    return entries.map((entry, idx) => {
      const posix = posixAll[idx];
      const { name } = extractDisplayName(posix, posixAll);
      return {
        path: entry.path,
        name,
        description: posix,
        missing: entry.exists === false,
      };
    });
  }, [productMode, awbProjects, entries]);
}

export function getProjectPickerDisplayName(
  cwd: string | null | undefined,
  projectOptions: readonly FolderPickerOption[] | undefined,
  deviceLinkDeviceId?: string | null,
): string | null {
  if (!cwd || isAwbDefaultWorkdir(cwd)) return null;
  const normalizedCwd = toPosixPath(cwd);
  const selectedProject = projectOptions?.find((project) => {
    const pathMatches = project.path === cwd || toPosixPath(project.path) === normalizedCwd;
    if (!pathMatches) return false;
    return deviceLinkDeviceId
      ? project.remoteDevice?.deviceId === deviceLinkDeviceId
      : project.remoteDevice === undefined;
  });
  if (selectedProject) return selectedProject.name;
  // AWB logical workdirs: basename after awb://
  if (normalizedCwd.startsWith('awb://')) {
    const rest = normalizedCwd.slice('awb://'.length).replace(/^\/+/, '');
    const name = rest.split('/')[0];
    if (name) return name;
  }
  const parts = normalizedCwd.split('/').filter(Boolean);
  return parts[parts.length - 1] || cwd;
}

export function getProjectPickerEmptyLabelKey(mode: ProjectPickerEmptyLabelMode): string {
  return mode === 'generic'
    ? 'newChat.folderPicker.dialogueOrSelectProject'
    : 'newChat.folderPicker.dialogue';
}

import { useMemo } from 'react';

import type { FolderPickerOption } from '@/components/new-chat/FolderPickerPopover';
import { useKnownAwbProjects } from '@/hooks/useKnownAwbProjects';
import { awbRequireRemoteWorkspace } from '../../shared/awbProductMode';

/**
 * 产品模式下可当会话目标的 SSH 项目行(`ssh://<host>/dir`)。
 *
 * 为什么单独一个 hook 而不是并进 `useProjectPickerOptions`:那个是自动化任务共用的
 * 源,调度语义刻意收在「只选已有 AWB 工作区」。而「这条会话跑在哪」这类选择——新建
 * 会话、任务导入、移动到项目——SSH 项目都是合法目标:Claude 一样跑在 Server 上,
 * 只是用 beatrice_ssh 去操作那台远端机器。
 *
 * 非产品模式返回空数组(那时的目标是本机目录)。
 */
export function useSshProjectOptions(): FolderPickerOption[] {
  const productMode = awbRequireRemoteWorkspace();
  const knownAwbProjects = useKnownAwbProjects();
  return useMemo<FolderPickerOption[]>(() => {
    if (!productMode) return [];
    return knownAwbProjects
      .filter((project) => project.host && project.workingDir.startsWith('ssh://'))
      .map((project) => ({
        key: `ssh:${project.workingDir}`,
        path: project.workingDir,
        name: project.name,
        description: project.hostLabel ?? project.host ?? '',
        sshProject: true,
      }));
  }, [knownAwbProjects, productMode]);
}

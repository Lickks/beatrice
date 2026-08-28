import { Folder, FolderPlus, MessageCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { FolderPickerOption } from '@/components/new-chat/FolderPickerPopover';
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu';
import { useSshProjectOptions } from '@/hooks/useSshProjectOptions';
import { cn } from '@/lib/utils';

export interface SessionProjectMoveSubmenuProps {
  projectOptions: readonly FolderPickerOption[];
  currentWorkingDir?: string | null;
  isDialogue: boolean;
  /** AWB 会话:目标只能是 Server 工作区,本机目录对话框对它没有意义。 */
  hideBrowseProject?: boolean;
  onSelectProject: (workingDir: string) => void;
  onBrowseProject: () => void;
  onMoveToDialogue: () => void;
}

function normalizePath(value: string | null | undefined): string | null {
  if (!value) return null;
  return value.replace(/\\/g, '/').replace(/\/+$/, '') || value;
}

export function SessionProjectMoveSubmenu({
  projectOptions,
  currentWorkingDir,
  isDialogue,
  hideBrowseProject = false,
  onSelectProject,
  onBrowseProject,
  onMoveToDialogue,
}: SessionProjectMoveSubmenuProps) {
  const { t } = useTranslation();
  const normalizedCurrent = normalizePath(currentWorkingDir);
  // 调用方传进来的是 `useProjectPickerOptions()`(调度共用、只列 AWB 工作区)。
  // 「这条会话跑在哪」允许 SSH 项目,在这里并一次,三个调用点(侧栏行 / 卡片 /
  // 会话头部)一起生效。
  const sshProjectOptions = useSshProjectOptions();
  const allProjectOptions = [...projectOptions, ...sshProjectOptions];

  return (
    <>
      <div className="px-3 py-1.5 text-xs font-medium text-[var(--cmd-palette-item-meta)]">
        {t('ccAgent.sidebar.sessionMenu.moveToProjectHeading')}
      </div>
      <div className="pending-queue-scroll -mr-1 max-h-[224px] overflow-x-hidden overflow-y-auto pr-1">
        {allProjectOptions.length > 0 ? (
          allProjectOptions.map((project) => {
            const isCurrent = normalizePath(project.path) === normalizedCurrent;
            return (
              <DropdownMenuItem
                key={project.path}
                disabled={isCurrent}
                onSelect={() => onSelectProject(project.path)}
                className={cn(
                  'h-auto min-h-9 px-3 py-2 rounded-md text-sm text-[var(--msg-assistant-text)]',
                  'focus:bg-[var(--cmd-palette-item-hover)]',
                  'data-[disabled]:opacity-50 data-[disabled]:pointer-events-none',
                )}
              >
                <Folder size={16} className="mr-2 shrink-0 text-[var(--folder-item-icon)]" />
                <div className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate">{project.name}</span>
                  {project.description && (
                    <span className="truncate text-xs text-[var(--cmd-palette-item-meta)]">
                      {project.description}
                    </span>
                  )}
                </div>
              </DropdownMenuItem>
            );
          })
        ) : (
          <div className="px-3 py-2 text-sm text-[var(--cmd-palette-item-meta)]">
            {t('ccAgent.sidebar.sessionMenu.noProjects')}
          </div>
        )}
      </div>
      {!hideBrowseProject && (
        <>
          <DropdownMenuSeparator className="my-1 h-px bg-[var(--cmd-palette-border)]" />
          <DropdownMenuItem
            onSelect={() => onBrowseProject()}
            className="h-8 px-3 rounded-md text-sm text-[var(--msg-assistant-text)] focus:bg-[var(--cmd-palette-item-hover)]"
          >
            <FolderPlus size={16} className="mr-2 shrink-0 text-[var(--folder-item-icon)]" />
            {t('ccAgent.sidebar.sessionMenu.browseProjectFolder')}
          </DropdownMenuItem>
        </>
      )}
      <DropdownMenuSeparator className="my-1 h-px bg-[var(--cmd-palette-border)]" />
      <DropdownMenuItem
        disabled={isDialogue}
        onSelect={() => onMoveToDialogue()}
        className="h-8 px-3 rounded-md text-sm text-[var(--msg-assistant-text)] focus:bg-[var(--cmd-palette-item-hover)] data-[disabled]:opacity-50 data-[disabled]:pointer-events-none"
      >
        <MessageCircle size={16} className="mr-2 shrink-0 text-[var(--folder-item-icon)]" />
        {t('ccAgent.sidebar.sessionMenu.moveToDialogue')}
      </DropdownMenuItem>
    </>
  );
}

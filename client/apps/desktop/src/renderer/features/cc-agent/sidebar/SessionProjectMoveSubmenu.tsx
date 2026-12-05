import { ChevronRight, Cloud, Folder, MessageCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { SoloProjectActionLabel } from '@/components/awb/SoloProjectActionLabel';
import type { FolderPickerOption } from '@/components/new-chat/FolderPickerPopover';
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@/components/ui/dropdown-menu';
import { AWB_DEFAULT_WORKDIR, isAwbBackedWorkdir, isAwbDefaultWorkdir } from '../../../../shared/awbProfile';
import { normalizeWorkingDirForStorage } from '../../../../shared/workingDir';
import { MENU_ROW_CLASS } from './menuStyles';

interface Props {
  currentWorkingDir: string | null;
  projectOptions: readonly FolderPickerOption[];
  onMove: (workingDir: string) => void;
  onCreateEmptyProject: () => void;
  onImportLocalFolder: () => void;
  onAddRemoteProject: () => void;
  disabled?: boolean;
}

export function SessionProjectMoveSubmenu({
  currentWorkingDir, projectOptions, onMove, onCreateEmptyProject, onImportLocalFolder, onAddRemoteProject, disabled,
}: Props) {
  const { t } = useTranslation();
  const current = normalizeWorkingDirForStorage(currentWorkingDir);
  const projects = projectOptions.filter(option =>
    !option.remoteDevice && !option.missing &&
    isAwbBackedWorkdir(option.path) && !isAwbDefaultWorkdir(option.path));
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger className={MENU_ROW_CLASS} disabled={disabled}>
        <span className="flex-1">{t('ccAgent.sidebar.sessionMenu.moveToProject')}</span>
        <ChevronRight size={14} className="ml-2 shrink-0" />
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent sideOffset={4} className="w-80 max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto">
        <div className="px-3 py-1.5 text-xs font-medium text-[var(--cmd-palette-item-meta)]">
          {t('ccAgent.sidebar.sessionMenu.moveToProjectHeading')}
        </div>
        <div className="pending-queue-scroll max-h-56 overflow-x-hidden overflow-y-auto">
          {projects.length === 0 && (
            <div className="px-3 py-2 text-sm text-[var(--cmd-palette-item-meta)]">
              {t('ccAgent.sidebar.sessionMenu.noProjects')}
            </div>
          )}
          {projects.map(project => {
            const Icon = project.sshProject ? Cloud : Folder;
            return (
              <DropdownMenuItem
                key={project.path}
                className="h-auto min-h-9 px-3 py-2"
                aria-label={project.name}
                aria-description={project.path}
                disabled={normalizeWorkingDirForStorage(project.path) === current}
                onSelect={() => onMove(project.path)}
              >
                <Icon size={16} className="mr-2 shrink-0 text-[var(--folder-item-icon)]" aria-hidden />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate" title={project.name}>{project.name}</span>
                  <span className="truncate text-xs text-[var(--cmd-palette-item-meta)]" title={project.path}>
                    {project.path}
                  </span>
                </span>
              </DropdownMenuItem>
            );
          })}
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuItem className="h-8 gap-2" onSelect={onCreateEmptyProject}>
          <SoloProjectActionLabel action="create" />
        </DropdownMenuItem>
        <DropdownMenuItem className="h-8 gap-2" onSelect={onImportLocalFolder}>
          <SoloProjectActionLabel action="open" />
        </DropdownMenuItem>
        <DropdownMenuItem className="h-8 gap-2" onSelect={onAddRemoteProject}>
          <SoloProjectActionLabel action="remote" />
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          className="h-8 px-3"
          disabled={isAwbDefaultWorkdir(current)}
          onSelect={() => onMove(AWB_DEFAULT_WORKDIR)}
        >
          <MessageCircle size={16} className="mr-2 shrink-0 text-[var(--folder-item-icon)]" aria-hidden />
          {t('ccAgent.sidebar.sessionMenu.moveToDialogue')}
        </DropdownMenuItem>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

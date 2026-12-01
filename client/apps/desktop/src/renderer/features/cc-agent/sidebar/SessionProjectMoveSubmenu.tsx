import { ChevronRight, Cloud, Folder } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { FolderPickerOption } from '@/components/new-chat/FolderPickerPopover';
import {
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@/components/ui/dropdown-menu';
import { isAwbBackedWorkdir } from '../../../../shared/awbProfile';
import { normalizeWorkingDirForStorage } from '../../../../shared/workingDir';
import { MENU_ITEM_CLASS, MENU_ROW_CLASS } from './menuStyles';

interface Props {
  currentWorkingDir: string | null;
  projectOptions: readonly FolderPickerOption[];
  onMove: (workingDir: string) => void;
}

export function SessionProjectMoveSubmenu({ currentWorkingDir, projectOptions, onMove }: Props) {
  const { t } = useTranslation();
  const current = normalizeWorkingDirForStorage(currentWorkingDir);
  const projects = projectOptions.filter(option =>
    !option.remoteDevice && !option.missing && isAwbBackedWorkdir(option.path));
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger className={MENU_ROW_CLASS}>
        <span className="flex-1">{t('ccAgent.sidebar.sessionMenu.moveToProject')}</span>
        <ChevronRight size={14} className="ml-2 shrink-0" />
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent
        sideOffset={4}
        className="w-[280px] overflow-hidden"
      >
        <div className="px-3 py-1.5 text-xs font-medium text-[var(--cmd-palette-item-meta)]">
          {t('ccAgent.sidebar.sessionMenu.moveToProjectHeading')}
        </div>
        <div className="pending-queue-scroll max-h-56 overflow-y-auto">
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
                className={MENU_ITEM_CLASS}
                disabled={normalizeWorkingDirForStorage(project.path) === current}
                onSelect={() => onMove(project.path)}
              >
                <Icon size={16} className="mr-2 shrink-0" />
                <span className="truncate" title={project.name}>{project.name}</span>
              </DropdownMenuItem>
            );
          })}
        </div>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

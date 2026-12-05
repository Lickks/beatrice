// Modified by the Beatrice project.
import type { ComponentProps } from 'react';
import { Cloud, Folder } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import type { FolderPickerOption } from './FolderPickerPopover';

// Four complete 56px rows. Extra projects start below the scroll boundary.
export const PROJECT_PICKER_ROW_CLASS = 'h-14';

export function ProjectPickerList({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      {...props}
      data-folder-picker-scroll="true"
      className={cn(
        'pending-queue-scroll max-h-56 overflow-x-hidden overflow-y-auto overscroll-contain',
        className,
      )}
    />
  );
}

export function ProjectPickerLabel({ project }: { project: FolderPickerOption }) {
  const { t } = useTranslation();
  const Icon = project.sshProject ? Cloud : Folder;

  return (
    <>
      <Icon size={20} aria-hidden className={cn('shrink-0 text-[var(--folder-item-icon)]', project.missing && 'opacity-50')} />
      <span className={cn('flex min-w-0 flex-1 flex-col items-start', project.missing && 'opacity-50')}>
        <span className="w-full truncate text-sm font-medium text-[var(--folder-item-name)]" title={project.name}>
          {project.name}
        </span>
        {(project.description || project.missing) && (
          <span className="w-full truncate text-xs text-[var(--folder-item-path)]" title={project.description}>
            {project.missing && (
              <span className="text-[var(--error-fg)]">
                {t('newChat.folderPicker.missingDir')}{project.description ? ' · ' : ''}
              </span>
            )}
            {project.description}
          </span>
        )}
      </span>
    </>
  );
}

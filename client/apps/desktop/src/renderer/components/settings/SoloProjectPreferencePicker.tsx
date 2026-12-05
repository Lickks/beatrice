// Modified by the Beatrice project.
import { useState, type ComponentProps } from 'react';
import { ChevronDown } from 'lucide-react';

import { FolderPickerPopover, type FolderPickerOption } from '@/components/new-chat/FolderPickerPopover';
import { selectTriggerClass } from '@/components/ui/select';
import { cn } from '@/lib/utils';

interface Props {
  projects: readonly FolderPickerOption[];
  value: string;
  emptyValue: string;
  emptyLabel: string;
  onSelect: (value: string) => void | Promise<void>;
  triggerProps: Pick<ComponentProps<'button'>, 'id' | 'aria-label' | 'aria-describedby' | 'className'>;
}

export function SoloProjectPreferencePicker({ projects, value, emptyValue, emptyLabel, onSelect, triggerProps }: Props) {
  const [open, setOpen] = useState(false);
  const label = value === emptyValue
    ? emptyLabel
    : projects.find(project => project.path === value)?.name ?? value;

  return (
    <FolderPickerPopover
      open={open}
      onOpenChange={setOpen}
      onSelect={(path, source) => onSelect(source === 'dialogue' ? emptyValue : path)}
      projectOptions={projects}
      emptyChoiceLabel={emptyLabel}
      allowRemove={false}
      hideLocalWorkspaceActions
    >
      <button
        {...triggerProps}
        type="button"
        aria-description={label}
        className={cn(selectTriggerClass(), 'min-w-0', triggerProps.className)}
      >
        <span className="min-w-0 truncate" title={label}>{label}</span>
        <ChevronDown size={14} className="shrink-0" aria-hidden />
      </button>
    </FolderPickerPopover>
  );
}

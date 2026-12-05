import { Cloud, FolderOpen, Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

const actions = {
  create: { icon: Plus, label: 'ccAgent.sidebar.blankProject.title' },
  open: { icon: FolderOpen, label: 'ccAgent.sidebar.addProjectLocal' },
  remote: { icon: Cloud, label: 'ccAgent.sidebar.addProjectRemote' },
} as const;

export function SoloProjectActionLabel({
  action,
  iconClassName,
}: {
  action: keyof typeof actions;
  iconClassName: string;
}) {
  const { t } = useTranslation();
  const { icon: Icon, label } = actions[action];
  return (
    <>
      <Icon aria-hidden size={14} strokeWidth={1.8} className={cn('shrink-0', iconClassName)} />
      <span className="truncate">{t(label)}</span>
    </>
  );
}

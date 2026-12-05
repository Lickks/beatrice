import { Cloud, FolderOpen, Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';

const actions = {
  create: { icon: Plus, label: 'ccAgent.sidebar.blankProject.title' },
  open: { icon: FolderOpen, label: 'ccAgent.sidebar.addProjectLocal' },
  remote: { icon: Cloud, label: 'ccAgent.sidebar.addProjectRemote' },
} as const;

export function SoloProjectActionLabel({ action }: { action: keyof typeof actions }) {
  const { t } = useTranslation();
  const { icon: Icon, label } = actions[action];
  return (
    <>
      <Icon aria-hidden size={14} strokeWidth={1.8} className="shrink-0 text-[var(--cmd-palette-item-meta)]" />
      <span className="truncate">{t(label)}</span>
    </>
  );
}

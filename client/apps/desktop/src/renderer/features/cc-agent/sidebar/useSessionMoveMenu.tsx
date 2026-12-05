// Modified by the Beatrice project.
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { AwbCreateProjectDialog } from '@/components/awb/AwbCreateProjectDialog';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { importLocalProjectToAwb } from '@/lib/awbImportLocalProject';
import { toast } from '@/lib/toast';

export function useSessionMoveMenu(
  onMove: (workingDir: string) => void,
  { running, attached, disabled }: { running: boolean; attached?: boolean; disabled?: boolean },
) {
  const { t } = useTranslation();
  const importing = useRef(false);
  const [moveAfterCreate, setMoveAfterCreate] = useState<((workingDir: string) => void) | null>(null);
  const canPrepareTarget = () => {
    if (disabled || importing.current || moveAfterCreate) return false;
    if (running || attached) {
      toast.warning(t(attached
        ? 'ccAgent.sidebar.sessionMenu.moveToProjectAttachedBlocked'
        : 'ccAgent.sidebar.sessionMenu.moveToProjectRunningBlocked'));
      return false;
    }
    return true;
  };

  const onBrowseProject = async () => {
    if (!canPrepareTarget()) return;
    const owner = getDataOwnerGeneration();
    importing.current = true;
    try {
      const outcome = await importLocalProjectToAwb(t, undefined, { announceSuccess: false });
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (outcome.ok) onMove(outcome.imported.workingDir);
      else if (outcome.reason !== 'canceled') {
        toast.error(outcome.message ?? t('ccAgent.sidebar.createProjectFailed'));
      }
    } catch {
      if (isDataOwnerGenerationCurrent(owner)) toast.error(t('ccAgent.sidebar.createProjectFailed'));
    } finally {
      importing.current = false;
    }
  };

  const onNewProject = () => {
    if (!canPrepareTarget()) return;
    const owner = getDataOwnerGeneration();
    setMoveAfterCreate(() => (workingDir: string) => {
      if (isDataOwnerGenerationCurrent(owner)) onMove(workingDir);
    });
  };

  return {
    onMove,
    onBrowseProject,
    onNewProject,
    disabled,
    // The dropdown closes when selected. The dialog must live outside its content.
    dialog: moveAfterCreate && (
      <AwbCreateProjectDialog
        open
        onOpenChange={open => { if (!open) setMoveAfterCreate(null); }}
        onCreated={moveAfterCreate}
      />
    ),
  };
}

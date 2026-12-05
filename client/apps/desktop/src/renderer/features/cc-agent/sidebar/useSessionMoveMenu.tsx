// Modified by the Beatrice project.
import { useTranslation } from 'react-i18next';

import { useSoloProjectActions } from '@/components/awb/useSoloProjectActions';
import { toast } from '@/lib/toast';

export function useSessionMoveMenu(
  onMove: (workingDir: string) => void,
  { sessionId, running, attached, disabled }: { sessionId: string; running: boolean; attached?: boolean; disabled?: boolean },
) {
  const { t } = useTranslation();
  const actions = useSoloProjectActions({
    onProjectReady: onMove,
    scope: !disabled && sessionId,
    canPrepare: () => {
      if (!running && !attached) return true;
      toast.warning(t(attached
        ? 'ccAgent.sidebar.sessionMenu.moveToProjectAttachedBlocked'
        : 'ccAgent.sidebar.sessionMenu.moveToProjectRunningBlocked'));
      return false;
    },
  });

  return { onMove, disabled, ...actions };
}

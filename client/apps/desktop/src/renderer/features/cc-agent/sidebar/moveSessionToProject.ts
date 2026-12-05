import type { TFunction } from 'i18next';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import type { Session } from '@/lib/ccAgent.types';
import * as sessionService from '@/lib/sessionService';
import { toast } from '@/lib/toast';
import { isAwbDefaultWorkdir } from '../../../../shared/awbProfile';
import { normalizeWorkingDirForStorage } from '../../../../shared/workingDir';
import { canMoveSessionWorkspace } from './canMoveSessionWorkspace';

export async function moveSessionToProject(
  session: Session,
  target: string,
  running: boolean,
  t: TFunction,
) {
  if (!canMoveSessionWorkspace(session) || !session.workingDir ||
      normalizeWorkingDirForStorage(session.workingDir) === normalizeWorkingDirForStorage(target)) {
    return null;
  }
  if (running) {
    toast.warning(t('ccAgent.sidebar.sessionMenu.moveToProjectRunningBlocked'));
    return null;
  }

  const toDialogue = isAwbDefaultWorkdir(target);
  const owner = getDataOwnerGeneration();
  try {
    const result = await sessionService.moveProject(session.id, session.workingDir, target);
    if (!isDataOwnerGenerationCurrent(owner)) return null;
    if (result.ok) {
      toast.success(t(toDialogue
        ? 'ccAgent.sidebar.sessionMenu.moveToDialogueDone'
        : 'ccAgent.sidebar.sessionMenu.moveToProjectDone'));
      return result.patch;
    }
    if (result.reason === 'busy' || result.reason === 'attached') {
      toast.warning(t(result.reason === 'busy'
        ? 'ccAgent.sidebar.sessionMenu.moveToProjectRunningBlocked'
        : 'ccAgent.sidebar.sessionMenu.moveToProjectAttachedBlocked'));
      return null;
    }
    const reasonKey = {
      bindingMissing: 'ccAgent.sidebar.sessionMenu.moveBindingMissing',
      historyUnavailable: 'ccAgent.sidebar.sessionMenu.moveHistoryUnavailable',
      unconfirmed: 'ccAgent.sidebar.sessionMenu.moveUnconfirmed',
      unavailable: null,
    }[result.reason];
    if (reasonKey) {
      toast.error(t(reasonKey));
      return null;
    }
  } catch {
    if (!isDataOwnerGenerationCurrent(owner)) return null;
  }
  toast.error(t(toDialogue
    ? 'ccAgent.sidebar.sessionMenu.moveToDialogueFailed'
    : 'ccAgent.sidebar.sessionMenu.moveToProjectFailed'));
  return null;
}

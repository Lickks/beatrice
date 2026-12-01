import type { Session } from '@/lib/ccAgent.types';
import { isAwbBackedSession } from '../../../../shared/awbProfile';
import { isEmptyDraftSession } from '../lib/sessionDisplayTitle';

export function canMoveSessionWorkspace(session: Session): boolean {
  return session.status === 'active' &&
    (session.source === undefined || session.source === 'desktop') &&
    !session.hiddenAt && !session.orcaRole && !session.worktreePath &&
    !session.deviceLinkDeviceId && !isEmptyDraftSession(session) &&
    (session.agentKind === 'cc' || session.agentKind === 'codex') &&
    isAwbBackedSession(session.workingDir, session.remoteHostId, session.deviceLinkDeviceId);
}

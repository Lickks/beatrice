import { useEffect, useRef } from 'react';
import { useAuth } from '@/contexts/AuthContext';
import { getDraftSessionIds } from '@/lib/composerDraftStore';
import { createLogger } from '@/lib/logger';
import { isAwbProductModeEnabled } from '../../shared/awbProductMode';
import { useSoloTaskPreferences } from './useSoloTaskPreferences';

const log = createLogger('solo-idle-archive');
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

export function useSoloIdleArchive(viewedSessionIds: readonly string[]) {
  const { dataOwnerId } = useAuth();
  const { idleArchiveDays } = useSoloTaskPreferences(dataOwnerId);
  const viewed = useRef(viewedSessionIds);
  viewed.current = viewedSessionIds;
  useEffect(() => {
    if (!dataOwnerId || !idleArchiveDays || !isAwbProductModeEnabled()) return;
    let busy = false;
    const run = () => {
      if (busy) return;
      busy = true;
      const protectedIds = [...new Set([...viewed.current, ...getDraftSessionIds()])];
      void window.electronAPI.localDb.sessions.archiveIdleSolo(idleArchiveDays, protectedIds)
        .catch((error: unknown) => log.warn('could not archive idle tasks', error))
        .finally(() => { busy = false; });
    };
    run();
    const timer = window.setInterval(run, SWEEP_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [dataOwnerId, idleArchiveDays]);
}

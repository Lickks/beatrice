import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

import { dataOwnerStorageKey, LOCAL_DATA_OWNER_ID } from '../appSessionState.js';
import { getDbPathForUser } from '../localDb/index.js';
import { createLogger } from '../logger.js';
import { awbDataOwnerId, readAwbState, resolveAwbControlPlaneUrl, type AwbSessionCredentials } from './store.js';

const log = createLogger('awb/legacy-preferences');
const MARKER = 'legacy-awb-preferences-owner-v1.json';
let confirmedOwner: string | undefined;

export function hasConfirmedLegacyAwbPreferences(ownerId: string | null): boolean {
  return !!ownerId && confirmedOwner === ownerId;
}

/** A previously completed settings migration remains scoped to its original
 * account. The old shared namespace cannot be assigned based on a new login. */
export function migrateLegacyAwbPreferences(credentials: AwbSessionCredentials): void {
  const owner = awbDataOwnerId(credentials);
  if (confirmedOwner === owner) return;
  if (readAwbState().legacyRecoveryControlPlaneUrl !== resolveAwbControlPlaneUrl(credentials)) return;
  if (!fs.existsSync(getDbPathForUser(LOCAL_DATA_OWNER_ID))) return;

  const dataDir = app.getPath('userData');
  const marker = path.join(dataDir, MARKER);
  const ownerKey = dataOwnerStorageKey(owner);
  try {
    if (!fs.existsSync(marker)) return;
    const claim = JSON.parse(fs.readFileSync(marker, 'utf8')) as { ownerKey?: string; filesComplete?: boolean; exclusive?: boolean };
    // The 2.0.4 single-account answer was not independent ownership evidence.
    if (claim.ownerKey !== ownerKey || !claim.filesComplete || claim.exclusive === true) return;
    confirmedOwner = owner;
  } catch (error) {
    log.warn('legacy preference claim failed', { code: (error as NodeJS.ErrnoException).code });
  }
}

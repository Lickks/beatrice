import { app, dialog } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

import { dataOwnerStorageKey, LOCAL_DATA_OWNER_ID } from '../appSessionState.js';
import { getDbPathForUser } from '../localDb/index.js';
import { createLogger } from '../logger.js';
import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';
import { awbDataOwnerId, readAwbState, resolveAwbControlPlaneUrl, type AwbSessionCredentials } from './store.js';

const log = createLogger('awb/legacy-preferences');
const MARKER = 'legacy-awb-preferences-owner-v1.json';
const PREFERENCES = [
  'chat-embedding-settings.json',
  'compaction-settings.json',
  'memory-settings.json',
  'model-catalog-overrides.json',
  'model-disable-prefs.json',
  'prompt-recommendation-settings.json',
  'provider-order-prefs.json',
  'sidebar-settings.json',
  'subagent-model-settings.json',
] as const;

function mergeSidebarOverrides(source: string, destination: string): void {
  const previous: unknown = JSON.parse(fs.readFileSync(source, 'utf8'));
  const current: unknown = JSON.parse(fs.readFileSync(destination, 'utf8'));
  if (!previous || typeof previous !== 'object' || Array.isArray(previous)
    || !current || typeof current !== 'object' || Array.isArray(current)) return;
  const overrides = current as Record<string, unknown>;
  const prior = previous as Record<string, unknown>;
  let changed = false;
  for (const key of ['pinnedOrder', 'hiddenProjectKeys']) {
    if (Object.hasOwn(overrides, key) || !Array.isArray(prior[key])) continue;
    overrides[key] = prior[key];
    changed = true;
  }
  if (changed) atomicWriteFileSync(destination, JSON.stringify(overrides));
}

let confirmedOwner: string | undefined;
const deferredOwners = new Set<string>();

export function hasConfirmedLegacyAwbPreferences(ownerId: string | null): boolean {
  return !!ownerId && confirmedOwner === ownerId;
}

/** The old namespace was device-local and shared by accounts. A new login
 * alone cannot authorize taking its settings. The person at the device
 * confirms who should inherit them. The claim is exclusive to that owner. */
export function migrateLegacyAwbPreferences(credentials: AwbSessionCredentials): void {
  const owner = awbDataOwnerId(credentials);
  if (confirmedOwner === owner || deferredOwners.has(owner)) return;
  if (readAwbState().legacyRecoveryControlPlaneUrl !== resolveAwbControlPlaneUrl(credentials)) return;
  if (!fs.existsSync(getDbPathForUser(LOCAL_DATA_OWNER_ID))) return;

  const dataDir = app.getPath('userData');
  const marker = path.join(dataDir, MARKER);
  const ownerKey = dataOwnerStorageKey(owner);
  try {
    if (!fs.existsSync(marker)) {
      const locale = app.getLocale();
      const zh = locale.startsWith('zh');
      const selection = dialog.showMessageBoxSync({
        type: 'question',
        buttons: zh ? ['恢复旧设置', '稍后'] : ['Restore settings', 'Later'],
        defaultId: 1,
        cancelId: 1,
        message: zh ? '恢复升级前的个人设置？' : 'Restore your settings from before the upgrade?',
        detail: zh
          ? `如果这台电脑上升级前保存的 Beatrice 设置属于当前账号（${credentials.displayName}），可以恢复。包括原有自定义工具和终端页签。升级后已经保存的设置会保留。`
          : `Restore the previous settings if they belong to the current account (${credentials.displayName}). This includes custom tools and terminal tabs. Settings already saved after the upgrade are kept.`,
      });
      if (selection !== 0) {
        deferredOwners.add(owner);
        return;
      }
      try {
        fs.writeFileSync(marker, JSON.stringify({ ownerKey }), { flag: 'wx', mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    const claim = JSON.parse(fs.readFileSync(marker, 'utf8')) as { ownerKey?: string; filesComplete?: boolean };
    if (claim.ownerKey !== ownerKey) return;
    if (claim.filesComplete) {
      confirmedOwner = owner;
      return;
    }

    const source = path.join(dataDir, 'owners', dataOwnerStorageKey(LOCAL_DATA_OWNER_ID));
    const target = path.join(dataDir, 'owners', ownerKey);
    fs.mkdirSync(target, { recursive: true });
    let complete = true;
    for (const name of PREFERENCES) {
      try {
        const sourceFile = path.join(source, name);
        if (!fs.lstatSync(sourceFile).isFile()) continue;
        const targetFile = path.join(target, name);
        if (name === 'sidebar-settings.json' && fs.existsSync(targetFile)) {
          mergeSidebarOverrides(sourceFile, targetFile);
        } else {
          fs.copyFileSync(sourceFile, targetFile, fs.constants.COPYFILE_EXCL);
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'EEXIST') {
          complete = false;
          log.warn('legacy preference copy failed', { name, code });
        }
      }
    }
    if (complete) atomicWriteFileSync(marker, JSON.stringify({ ownerKey, filesComplete: true }));
    confirmedOwner = owner;
  } catch (error) {
    log.warn('legacy preference claim failed', { code: (error as NodeJS.ErrnoException).code });
  }
}

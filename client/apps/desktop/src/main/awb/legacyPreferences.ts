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
let exclusiveOwner: string | undefined;
const deferredOwners = new Set<string>();

export function hasConfirmedLegacyAwbPreferences(ownerId: string | null): boolean {
  return !!ownerId && confirmedOwner === ownerId;
}

export function ownsCompleteLegacyAwbData(ownerId: string): boolean {
  return exclusiveOwner === ownerId;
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
        buttons: zh ? ['旧数据只属于当前账号', '多账号共用或不确定'] : ['Only this account used the old data', 'Shared or uncertain'],
        defaultId: 1,
        cancelId: 1,
        message: zh ? '核对升级前的数据归属' : 'Check ownership of the data from before the upgrade',
        detail: zh
          ? `如果这台电脑升级前只用过当前账号（${credentials.displayName}），客户端会承接原有的会话、附件、自动化和设置。其他情况下，只核对并迁移能确认归属的资料。`
          : `If this device only used this account (${credentials.displayName}) before upgrading, Beatrice will carry over conversations, attachments, automations and settings. Otherwise, it will restore only data whose ownership can be verified.`,
      });
      if (selection !== 0) {
        deferredOwners.add(owner);
        return;
      }
      try {
        fs.writeFileSync(marker, JSON.stringify({ ownerKey, exclusive: true }), { flag: 'wx', mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    const claim = JSON.parse(fs.readFileSync(marker, 'utf8')) as { ownerKey?: string; filesComplete?: boolean; exclusive?: boolean };
    if (claim.ownerKey !== ownerKey) return;
    if (claim.exclusive === undefined) {
      const zh = app.getLocale().startsWith('zh');
      claim.exclusive = dialog.showMessageBoxSync({
        type: 'question',
        buttons: zh ? ['旧数据只属于当前账号', '多账号共用或不确定'] : ['Only this account used the old data', 'Shared or uncertain'],
        defaultId: 1,
        cancelId: 1,
        message: zh ? '核对旧库的完整归属' : 'Check ownership of the old database',
        detail: zh
          ? `如果升级前的会话、附件和自动化均属于当前账号（${credentials.displayName}），可把缺少的旧数据并入现有账号库，保留升级后写入的数据。曾共用旧库或无法确认时，请选择第二项。`
          : `If all old conversations, attachments and automations belong to ${credentials.displayName}, missing records will be merged without replacing current data. Choose the second option if the old database was shared or ownership is uncertain.`,
      }) === 0;
      atomicWriteFileSync(marker, JSON.stringify(claim));
    }
    if (claim.exclusive) exclusiveOwner = owner;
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
    if (complete) atomicWriteFileSync(marker, JSON.stringify({ ...claim, filesComplete: true }));
    confirmedOwner = owner;
  } catch (error) {
    log.warn('legacy preference claim failed', { code: (error as NodeJS.ErrnoException).code });
  }
}

/** Execution data can contain private instructions. The old settings claim
 * does not grant access to old automations, goals, run output or queued input. */
export function confirmLegacyAwbRuntime(credentials: AwbSessionCredentials): boolean {
  const owner = awbDataOwnerId(credentials);
  if (!hasConfirmedLegacyAwbPreferences(owner)) return false;
  const dataDir = app.getPath('userData');
  const file = path.join(dataDir, 'legacy-awb-runtime-owner-v1.json');
  const ownerKey = dataOwnerStorageKey(owner);
  if (fs.existsSync(file)) {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as { ownerKey?: string; confirmed?: boolean };
    return saved.ownerKey === ownerKey && saved.confirmed === true;
  }
  const zh = app.getLocale().startsWith('zh');
  const confirmed = dialog.showMessageBoxSync({
    type: 'question',
    buttons: zh ? ['确认归属并恢复', '留在旧库'] : ['Confirm ownership and restore', 'Keep in old database'],
    defaultId: 1,
    cancelId: 1,
    message: zh ? '核对旧自动化和任务数据' : 'Check ownership of old automation and task data',
    detail: zh
      ? `仅当升级前的自动化、运行记录、任务目标和待发送内容都属于当前账号（${credentials.displayName}）时才确认。迁入的自动化和目标会暂停，旧队列不会发送。`
      : `Confirm only if the old automations, run history, task goals and queued messages belong to this account (${credentials.displayName}). Restored automations and goals are paused, and old queued messages are never sent.`,
  }) === 0;
  try {
    fs.writeFileSync(file, JSON.stringify({ ownerKey, confirmed }), { flag: 'wx', mode: 0o600 });
    return confirmed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as { ownerKey?: string; confirmed?: boolean };
    return saved.ownerKey === ownerKey && saved.confirmed === true;
  }
}

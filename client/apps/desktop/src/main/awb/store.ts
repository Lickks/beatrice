import { app } from 'electron';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  DEFAULT_AWB_CONNECTION_STATE,
  type AwbClientProfile,
  type AwbConnectionState,
  type AwbPublicSnapshot,
  parseClientProfileJson,
  toPublicSnapshot,
} from '../../shared/awbProfile.js';
import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';

const FILE_NAME = 'awb-connection.json';

function filePath(): string {
  return path.join(app.getPath('userData'), FILE_NAME);
}

function readRaw(): AwbConnectionState {
  const p = filePath();
  try {
    if (!fs.existsSync(p)) return { ...DEFAULT_AWB_CONNECTION_STATE };
    const text = fs.readFileSync(p, 'utf8');
    if (text.length > 64 * 1024) return { ...DEFAULT_AWB_CONNECTION_STATE };
    const raw = JSON.parse(text) as Partial<AwbConnectionState>;
    const profile = raw.profile
      ? parseClientProfileJson({
          server_url: (raw.profile as AwbClientProfile).serverUrl,
          access_token: (raw.profile as AwbClientProfile).accessToken,
          operator: (raw.profile as AwbClientProfile).operator,
          display_name: (raw.profile as AwbClientProfile).displayName,
          kind: (raw.profile as AwbClientProfile).kind,
        })
      : null;
    return {
      profile,
      lastOkAt: typeof raw.lastOkAt === 'number' ? raw.lastOkAt : null,
      lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
    };
  } catch {
    return { ...DEFAULT_AWB_CONNECTION_STATE };
  }
}

let cache: AwbConnectionState | null = null;
let profileGeneration = 0;
const profileChangeListeners = new Set<() => void>();

function notifyProfileChanged(): void {
  for (const listener of profileChangeListeners) {
    try {
      listener();
    } catch {
      // Profile persistence must not fail because a main-process observer threw.
    }
  }
}

export function onAwbProfileChanged(listener: () => void): () => void {
  profileChangeListeners.add(listener);
  return () => profileChangeListeners.delete(listener);
}

export function readAwbState(): AwbConnectionState {
  if (!cache) cache = readRaw();
  return cache;
}

export function readAwbPublic(): AwbPublicSnapshot {
  return toPublicSnapshot(readAwbState());
}

export function readAwbProfile(): AwbClientProfile | null {
  return readAwbState().profile;
}

/**
 * Stable, credential-free namespace for caches owned by one AWB profile.
 * Token rotation preserves valid copies; server/operator switches cannot share them.
 */
export function awbCacheEndpointId(profile: AwbClientProfile): string {
  const parsed = new URL(profile.serverUrl);
  parsed.hash = '';
  parsed.search = '';
  parsed.hostname = parsed.hostname.toLowerCase();
  parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
  const normalizedServerUrl = parsed.toString().replace(/\/$/, '');
  const fingerprint = createHash('sha256')
    .update(`${normalizedServerUrl}\n${profile.operator.trim()}`)
    .digest('hex')
    .slice(0, 24);
  return `awb:${fingerprint}`;
}

export function readAwbCacheEndpointId(): string {
  const profile = readAwbProfile();
  if (!profile) throw new Error('AWB profile not configured');
  return awbCacheEndpointId(profile);
}

export interface AwbProfileContext {
  profile: AwbClientProfile;
  endpointId: string;
  generation: number;
}

export function captureAwbProfileContext(): AwbProfileContext {
  const profile = readAwbProfile();
  if (!profile) throw new Error('AWB profile not configured');
  return {
    profile: { ...profile },
    endpointId: awbCacheEndpointId(profile),
    generation: profileGeneration,
  };
}

export function isAwbProfileContextCurrent(context: Pick<AwbProfileContext, 'generation'>): boolean {
  return context.generation === profileGeneration;
}

export function readAwbProfileGeneration(): number {
  return profileGeneration;
}

/** Invalidate in-flight profile-bound operations BEFORE draining them. */
export function bumpAwbProfileGeneration(): number {
  profileGeneration += 1;
  return profileGeneration;
}

function writeState(next: AwbConnectionState, bumpProfileGeneration = false): void {
  if (bumpProfileGeneration) profileGeneration += 1;
  cache = next;
  atomicWriteFileSync(filePath(), `${JSON.stringify(next, null, 2)}\n`);
  if (bumpProfileGeneration) notifyProfileChanged();
}

export function saveAwbProfile(profile: AwbClientProfile): AwbPublicSnapshot {
  writeState({
    profile,
    lastOkAt: null,
    lastError: null,
  }, true);
  return readAwbPublic();
}

export function clearAwbProfile(): AwbPublicSnapshot {
  writeState({ ...DEFAULT_AWB_CONNECTION_STATE }, true);
  return readAwbPublic();
}

export function markAwbOk(): AwbPublicSnapshot {
  const cur = readAwbState();
  writeState({ ...cur, lastOkAt: Date.now(), lastError: null });
  return readAwbPublic();
}

export function markAwbError(message: string): AwbPublicSnapshot {
  const cur = readAwbState();
  writeState({ ...cur, lastError: message.slice(0, 500) });
  return readAwbPublic();
}

export const __testing = { filePath, resetCache: () => { cache = null; } };

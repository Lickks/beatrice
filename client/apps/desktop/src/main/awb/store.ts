import { app } from 'electron';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { AwbPublicSnapshot } from '../../shared/awbProfile.js';
import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';

const FILE_NAME = 'awb-session.json';
const LEGACY_FILE_NAME = 'awb-connection.json';

export interface AwbClientProfile {
  user: string;
  operator: string;
  displayName: string;
  controlAccessToken: string;
  controlExpiresAt: number;
  nodeId: string;
  nodeUrl: string;
  nodeAccessToken: string;
  nodeExpiresAt: number;
}

export interface AwbConnectionState {
  profile: AwbClientProfile | null;
  lastOkAt: number | null;
  lastError: string | null;
}

const EMPTY_STATE: AwbConnectionState = { profile: null, lastOkAt: null, lastError: null };

function filePath(): string {
  return path.join(app.getPath('userData'), FILE_NAME);
}

function legacyFilePath(): string {
  return path.join(app.getPath('userData'), LEGACY_FILE_NAME);
}

function cleanLegacyProfile(): void {
  try {
    fs.rmSync(legacyFilePath(), { force: true });
  } catch {
    // Best effort. A legacy profile is never imported.
  }
}

function requiredString(raw: Record<string, unknown>, key: keyof AwbClientProfile): string {
  const value = raw[key];
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${key} required`);
  return value.trim();
}

function requiredExpiry(
  raw: Record<string, unknown>,
  key: 'controlExpiresAt' | 'nodeExpiresAt',
): number {
  const value = raw[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${key} required`);
  }
  return value;
}

export function parseStoredAwbProfile(raw: unknown): AwbClientProfile {
  if (!raw || typeof raw !== 'object') throw new Error('profile required');
  const src = raw as Record<string, unknown>;
  const profile: AwbClientProfile = {
    user: requiredString(src, 'user'),
    operator: requiredString(src, 'operator'),
    displayName: requiredString(src, 'displayName'),
    controlAccessToken: requiredString(src, 'controlAccessToken'),
    controlExpiresAt: requiredExpiry(src, 'controlExpiresAt'),
    nodeId: requiredString(src, 'nodeId'),
    nodeUrl: requiredString(src, 'nodeUrl').replace(/\/+$/, ''),
    nodeAccessToken: requiredString(src, 'nodeAccessToken'),
    nodeExpiresAt: requiredExpiry(src, 'nodeExpiresAt'),
  };
  const nodeUrl = new URL(profile.nodeUrl);
  if (!['http:', 'https:'].includes(nodeUrl.protocol)) throw new Error('nodeUrl must be http(s)');
  return profile;
}

function readRaw(): AwbConnectionState {
  cleanLegacyProfile();
  try {
    const p = filePath();
    if (!fs.existsSync(p)) return { ...EMPTY_STATE };
    const text = fs.readFileSync(p, 'utf8');
    if (text.length > 64 * 1024) return { ...EMPTY_STATE };
    const raw = JSON.parse(text) as Partial<AwbConnectionState>;
    return {
      profile: raw.profile ? parseStoredAwbProfile(raw.profile) : null,
      lastOkAt: typeof raw.lastOkAt === 'number' ? raw.lastOkAt : null,
      lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
    };
  } catch {
    try {
      fs.rmSync(filePath(), { force: true });
    } catch {
      // Best effort cleanup of incompatible state.
    }
    return { ...EMPTY_STATE };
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
      // Observers cannot break persistence.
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

export function readAwbProfile(): AwbClientProfile | null {
  return readAwbState().profile;
}

export function readAwbPublic(): AwbPublicSnapshot {
  const state = readAwbState();
  const p = state.profile;
  return {
    configured: Boolean(p),
    user: p?.user ?? null,
    operator: p?.operator ?? null,
    displayName: p?.displayName ?? null,
    nodeId: p?.nodeId ?? null,
    controlExpiresAt: p?.controlExpiresAt ?? null,
    nodeExpiresAt: p?.nodeExpiresAt ?? null,
    lastOkAt: state.lastOkAt,
    lastError: state.lastError,
  };
}

export function awbCacheEndpointId(profile: AwbClientProfile): string {
  const fingerprint = createHash('sha256')
    .update(`${profile.nodeId.trim()}\n${profile.operator.trim()}`)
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

export function isAwbProfileContextCurrent(
  context: Pick<AwbProfileContext, 'generation'>,
): boolean {
  return context.generation === profileGeneration;
}

export function readAwbProfileGeneration(): number {
  return profileGeneration;
}

export function bumpAwbProfileGeneration(): number {
  profileGeneration += 1;
  return profileGeneration;
}

function writeState(next: AwbConnectionState, bump = false): void {
  if (bump) profileGeneration += 1;
  cache = next;
  atomicWriteFileSync(filePath(), `${JSON.stringify(next, null, 2)}\n`);
  if (bump) notifyProfileChanged();
}

export function saveAwbProfile(profile: AwbClientProfile): AwbPublicSnapshot {
  writeState({ profile, lastOkAt: null, lastError: null }, true);
  return readAwbPublic();
}

export function clearAwbProfile(): AwbPublicSnapshot {
  writeState({ ...EMPTY_STATE }, true);
  return readAwbPublic();
}

export function markAwbOk(): AwbPublicSnapshot {
  writeState({ ...readAwbState(), lastOkAt: Date.now(), lastError: null });
  return readAwbPublic();
}

export function markAwbError(message: string): AwbPublicSnapshot {
  writeState({ ...readAwbState(), lastError: message.slice(0, 500) });
  return readAwbPublic();
}

export const __testing = {
  filePath,
  legacyFilePath,
  resetCache: () => {
    cache = null;
  },
};

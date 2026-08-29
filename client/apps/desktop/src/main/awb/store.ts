import { app } from 'electron';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { AwbPublicSnapshot } from '../../shared/awbProfile.js';
import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';
import {
  bakedInAwbControlPlaneUrl,
  tryNormalizeAwbControlPlaneUrl,
} from './controlPlaneUrl.js';

const FILE_NAME = 'awb-session.json';

export interface AwbSessionCredentials {
  user: string;
  operator: string;
  displayName: string;
  controlAccessToken: string;
  controlExpiresAt: number;
  nodeId: string;
  nodeUrl: string;
  nodeAccessToken: string;
  nodeExpiresAt: number;
  controlPlaneUrl?: string;
}

export interface AwbConnectionState {
  profile: AwbSessionCredentials | null;
  lastControlPlaneUrl: string | null;
  lastOkAt: number | null;
  lastError: string | null;
}

const EMPTY_STATE: AwbConnectionState = {
  profile: null,
  lastControlPlaneUrl: null,
  lastOkAt: null,
  lastError: null,
};

function storedControlPlaneUrl(raw: Record<string, unknown>, key: string): string | null {
  return tryNormalizeAwbControlPlaneUrl(raw[key]);
}

export function resolveAwbControlPlaneUrl(
  credentials?: Pick<AwbSessionCredentials, 'controlPlaneUrl'> | null,
  lastControlPlaneUrl?: string | null,
): string {
  return (
    tryNormalizeAwbControlPlaneUrl(credentials?.controlPlaneUrl) ??
    tryNormalizeAwbControlPlaneUrl(lastControlPlaneUrl) ??
    bakedInAwbControlPlaneUrl()
  );
}

function filePath(): string {
  return path.join(app.getPath('userData'), FILE_NAME);
}

function requiredString(raw: Record<string, unknown>, key: keyof AwbSessionCredentials): string {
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

export function parseStoredAwbSessionCredentials(raw: unknown): AwbSessionCredentials {
  if (!raw || typeof raw !== 'object') throw new Error('credentials required');
  const src = raw as Record<string, unknown>;
  const credentials: AwbSessionCredentials = {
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
  const controlPlaneUrl = storedControlPlaneUrl(src, 'controlPlaneUrl');
  if (controlPlaneUrl) credentials.controlPlaneUrl = controlPlaneUrl;
  const nodeUrl = new URL(credentials.nodeUrl);
  if (!['http:', 'https:'].includes(nodeUrl.protocol)) throw new Error('nodeUrl must be http(s)');
  return credentials;
}

function readRaw(): AwbConnectionState {
  try {
    const p = filePath();
    if (!fs.existsSync(p)) return { ...EMPTY_STATE };
    const text = fs.readFileSync(p, 'utf8');
    if (text.length > 64 * 1024) return { ...EMPTY_STATE };
    const raw = JSON.parse(text) as Partial<AwbConnectionState> & Record<string, unknown>;
    const profile = raw.profile ? parseStoredAwbSessionCredentials(raw.profile) : null;
    return {
      profile,
      lastControlPlaneUrl:
        storedControlPlaneUrl(raw, 'lastControlPlaneUrl') ??
        tryNormalizeAwbControlPlaneUrl(profile?.controlPlaneUrl),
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
let credentialsGeneration = 0;
const credentialsChangeListeners = new Set<() => void>();

function notifyCredentialsChanged(): void {
  for (const listener of credentialsChangeListeners) {
    try {
      listener();
    } catch {
      // Observers cannot break persistence.
    }
  }
}

export function onAwbSessionCredentialsChanged(listener: () => void): () => void {
  credentialsChangeListeners.add(listener);
  return () => credentialsChangeListeners.delete(listener);
}

export function readAwbState(): AwbConnectionState {
  if (!cache) cache = readRaw();
  return cache;
}

export function readAwbSessionCredentials(): AwbSessionCredentials | null {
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
    controlPlaneUrl: resolveAwbControlPlaneUrl(p, state.lastControlPlaneUrl),
    controlExpiresAt: p?.controlExpiresAt ?? null,
    nodeExpiresAt: p?.nodeExpiresAt ?? null,
    lastOkAt: state.lastOkAt,
    lastError: state.lastError,
  };
}

export function awbCacheEndpointId(credentials: AwbSessionCredentials): string {
  const fingerprint = createHash('sha256')
    .update(`${credentials.nodeId.trim()}\n${credentials.operator.trim()}`)
    .digest('hex')
    .slice(0, 24);
  return `awb:${fingerprint}`;
}

export function readAwbCacheEndpointId(): string {
  const credentials = readAwbSessionCredentials();
  if (!credentials) throw new Error('AWB session not configured');
  return awbCacheEndpointId(credentials);
}

export interface AwbCredentialsContext {
  credentials: AwbSessionCredentials;
  endpointId: string;
  generation: number;
}

export function captureAwbCredentialsContext(): AwbCredentialsContext {
  const credentials = readAwbSessionCredentials();
  if (!credentials) throw new Error('AWB session not configured');
  return {
    credentials: { ...credentials },
    endpointId: awbCacheEndpointId(credentials),
    generation: credentialsGeneration,
  };
}

export function isAwbCredentialsContextCurrent(
  context: Pick<AwbCredentialsContext, 'generation'>,
): boolean {
  return context.generation === credentialsGeneration;
}

/**
 * 身份是否还是同一个(operator + node),而不是"凭据有没有换过一次"。
 * node token TTL 只有 15 分钟,续期会 bump generation —— 跨越一次续期的长回合
 * 用 `isAwbCredentialsContextCurrent` 判会被当成换了账号。跨 turn 的长任务判
 * 身份用这个;单次 RPC 那种秒级操作继续用 generation 就够。
 */
export function isAwbCredentialsIdentityCurrent(
  context: Pick<AwbCredentialsContext, 'endpointId'>,
): boolean {
  const credentials = readAwbSessionCredentials();
  return credentials ? awbCacheEndpointId(credentials) === context.endpointId : false;
}

export function readAwbCredentialsGeneration(): number {
  return credentialsGeneration;
}

export function bumpAwbCredentialsGeneration(): number {
  credentialsGeneration += 1;
  return credentialsGeneration;
}

function writeState(next: AwbConnectionState, bump = false): void {
  if (bump) credentialsGeneration += 1;
  cache = next;
  atomicWriteFileSync(filePath(), `${JSON.stringify(next, null, 2)}\n`);
  if (bump) notifyCredentialsChanged();
}

export function saveAwbSessionCredentials(credentials: AwbSessionCredentials): AwbPublicSnapshot {
  const controlPlaneUrl = resolveAwbControlPlaneUrl(credentials);
  writeState(
    {
      profile: { ...credentials, controlPlaneUrl },
      lastControlPlaneUrl: controlPlaneUrl,
      lastOkAt: null,
      lastError: null,
    },
    true,
  );
  return readAwbPublic();
}

export function clearAwbSessionCredentials(): AwbPublicSnapshot {
  const lastControlPlaneUrl = readAwbState().lastControlPlaneUrl;
  writeState({ ...EMPTY_STATE, lastControlPlaneUrl }, true);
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
  resetCache: () => {
    cache = null;
  },
};

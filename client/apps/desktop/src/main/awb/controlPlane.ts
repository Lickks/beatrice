import { AwbHttpClient, AwbHttpError } from './httpClient.js';
import { bakedInAwbControlPlaneUrl, normalizeAwbControlPlaneUrl } from './controlPlaneUrl.js';
import {
  readAwbSessionCredentials,
  readAwbState,
  resolveAwbControlPlaneUrl,
  saveAwbSessionCredentials,
  type AwbSessionCredentials,
} from './store.js';

export function getAwbControlPlaneUrl(): string {
  try {
    const state = readAwbState();
    return resolveAwbControlPlaneUrl(state.profile, state.lastControlPlaneUrl);
  } catch {
    return bakedInAwbControlPlaneUrl();
  }
}

function stringField(raw: Record<string, unknown>, key: string): string {
  const value = raw[key];
  if (typeof value !== 'string' || !value.trim()) {
    throw new AwbHttpError(`invalid control plane response: ${key}`, 'bad_response');
  }
  return value.trim();
}

function expiryField(raw: Record<string, unknown>, key: string): number {
  const value = raw[key];
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim()
        ? Date.parse(value)
        : Number.NaN;
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new AwbHttpError(`invalid control plane response: ${key}`, 'bad_response');
  }
  return parsed;
}

function objectField(raw: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = raw[key];
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AwbHttpError(`invalid control plane response: ${key}`, 'bad_response');
  }
  return value as Record<string, unknown>;
}

export function parseControlSession(raw: unknown): AwbSessionCredentials {
  if (!raw || typeof raw !== 'object') {
    throw new AwbHttpError('invalid control plane response', 'bad_response');
  }
  const src = raw as Record<string, unknown>;
  const user = objectField(src, 'user');
  const node = objectField(src, 'node');
  return {
    user: stringField(user, 'id'),
    operator: stringField(user, 'username'),
    displayName: stringField(user, 'display_name'),
    controlAccessToken: stringField(src, 'control_token'),
    controlExpiresAt: expiryField(src, 'control_token_expires_at'),
    nodeId: stringField(node, 'id'),
    nodeUrl: stringField(node, 'url').replace(/\/+$/, ''),
    nodeAccessToken: stringField(src, 'node_token'),
    nodeExpiresAt: expiryField(src, 'node_token_expires_at'),
  };
}

export function parseControlResponse(raw: unknown): AwbSessionCredentials {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AwbHttpError('invalid control plane response envelope', 'bad_response');
  }
  return parseControlSession((raw as Record<string, unknown>).result);
}

async function controlRequest(
  path: string,
  token: string | null,
  body: Record<string, unknown>,
  controlPlaneUrl: string,
): Promise<AwbSessionCredentials> {
  const client = new AwbHttpClient(controlPlaneUrl, token ?? '');
  const raw = await client.requestJson(path, {
    method: 'POST',
    authenticated: Boolean(token),
    body,
  });
  const credentials = parseControlResponse(raw);
  return { ...credentials, controlPlaneUrl };
}

export async function loginAwb(
  operator: string,
  password: string,
  controlPlaneUrlRaw: string,
): Promise<AwbSessionCredentials> {
  const controlPlaneUrl = normalizeAwbControlPlaneUrl(controlPlaneUrlRaw);
  return controlRequest('/auth/login', null, { username: operator, password }, controlPlaneUrl);
}

let refreshFlight: Promise<AwbSessionCredentials> | null = null;

export function refreshAwbSession(): Promise<AwbSessionCredentials> {
  if (refreshFlight) return refreshFlight;
  refreshFlight = (async () => {
    const current = readAwbSessionCredentials();
    if (!current) throw new AwbHttpError('AWB session not configured', 'not_configured');
    const controlPlaneUrl = resolveAwbControlPlaneUrl(current);
    const refreshed = await controlRequest(
      '/auth/node-token',
      current.controlAccessToken,
      {},
      controlPlaneUrl,
    );
    saveAwbSessionCredentials(refreshed);
    return refreshed;
  })().finally(() => {
    refreshFlight = null;
  });
  return refreshFlight;
}

export async function logoutAwbSession(): Promise<void> {
  const current = readAwbSessionCredentials();
  if (!current) return;
  const client = new AwbHttpClient(resolveAwbControlPlaneUrl(current), current.controlAccessToken);
  await client.requestJson('/auth/logout', {
    method: 'POST',
    authenticated: true,
    body: {},
  });
}

export function createAwbNodeClient(): AwbHttpClient {
  const credentials = readAwbSessionCredentials();
  if (!credentials) throw new AwbHttpError('AWB session not configured', 'not_configured');
  return new AwbHttpClient(() => {
    const current = readAwbSessionCredentials();
    if (!current) throw new AwbHttpError('AWB session not configured', 'not_configured');
    return { baseUrl: current.nodeUrl, accessToken: current.nodeAccessToken };
  }, refreshAwbSession);
}

export const __testing = {
  resetRefreshFlight: () => {
    refreshFlight = null;
  },
};

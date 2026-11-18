import type { AwbSignedOutReason } from '../../shared/awbProfile.js';
import { AwbHttpClient, AwbHttpError } from './httpClient.js';
import { scopedEmployeeTicket } from './nodeScope.js';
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

/** 控制面换票 401 的码 → 给用户看的原因；`auth_invalid` 等其余码都是票过期。 */
export function signedOutReasonForCode(code: string | undefined): AwbSignedOutReason {
  if (code === 'auth_user_disabled') return 'account-unavailable';
  if (code === 'auth_session_revoked') return 'session-revoked';
  return 'expired';
}

export function refreshAwbSession(): Promise<AwbSessionCredentials> {
  if (refreshFlight) return refreshFlight;
  refreshFlight = (async () => {
    const current = readAwbSessionCredentials();
    if (!current) throw new AwbHttpError('AWB session not configured', 'not_configured');
    const controlPlaneUrl = resolveAwbControlPlaneUrl(current);
    let refreshed: AwbSessionCredentials;
    try {
      refreshed = await controlRequest('/auth/node-token', current.nodeAccessToken, {}, controlPlaneUrl);
    } catch (error) {
      // 控制面对换票回 401 = 这枚票被确定性作废，重试救不回来；网络错误、5xx 不算。
      if (error instanceof AwbHttpError && error.status === 401) {
        const { expireAwbSession } = await import('./ipc.js');
        await expireAwbSession(signedOutReasonForCode(error.code), current.nodeAccessToken);
      }
      throw error;
    }
    saveAwbSessionCredentials(refreshed);
    return refreshed;
  })().finally(() => {
    refreshFlight = null;
  });
  return refreshFlight;
}

/** 通知控制面作废 `credentials` 这枚票；调用方可能已先清了本地凭证，所以票由调用方传入。 */
export async function logoutAwbSession(credentials: AwbSessionCredentials): Promise<void> {
  const client = new AwbHttpClient(
    resolveAwbControlPlaneUrl(credentials),
    credentials.nodeAccessToken,
  );
  await client.requestJson('/auth/logout', {
    method: 'POST',
    authenticated: true,
    body: {},
  });
}

/** 本人历史跨节点汇总；不使用员工工位票，也不接受查询其他账号的参数。 */
export async function getPersonalUsageHistory(days: number): Promise<unknown> {
  if (!Number.isInteger(days) || days < 1 || days > 280) {
    throw new AwbHttpError('days must be between 1 and 280', 'bad_params', 400);
  }
  return requestPersonalUsage('/me/usage-history', { days });
}

export async function getPersonalUsageTaskRanking(startDate: unknown, endDate: unknown): Promise<unknown> {
  const day = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
  if (typeof startDate !== 'string' || !day.test(startDate) ||
      typeof endDate !== 'string' || !day.test(endDate)) {
    throw new AwbHttpError('start_date and end_date must be YYYY-MM-DD', 'bad_params', 400);
  }
  return requestPersonalUsage('/me/usage-task-ranking', { start_date: startDate, end_date: endDate });
}

async function requestPersonalUsage(path: string, body: Record<string, unknown>): Promise<unknown> {
  if (scopedEmployeeTicket()) throw new AwbHttpError('个人历史仅供登录用户本人查询', 'forbidden', 403);
  const client = new AwbHttpClient(() => {
    const current = readAwbSessionCredentials();
    if (!current) throw new AwbHttpError('AWB session not configured', 'not_configured');
    return { baseUrl: resolveAwbControlPlaneUrl(current), accessToken: current.nodeAccessToken };
  }, refreshAwbSession);
  const response = await client.requestJson<{ result: unknown }>(path, {
    method: 'POST', authenticated: true, body, timeoutMs: 120_000,
  });
  if (!response.result) throw new AwbHttpError('empty usage history', 'empty_result');
  return response.result;
}

/** 组长报表只使用登录用户票，员工工位票不得借用组长身份。 */
export async function getNodeUsage(params: Record<string, unknown>): Promise<unknown> {
  if (scopedEmployeeTicket()) throw new AwbHttpError('节点用量仅供登录组长查询', 'forbidden', 403);
  const client = new AwbHttpClient(() => {
    const current = readAwbSessionCredentials();
    if (!current) throw new AwbHttpError('AWB session not configured', 'not_configured');
    return { baseUrl: resolveAwbControlPlaneUrl(current), accessToken: current.nodeAccessToken };
  }, refreshAwbSession);
  const access = params.view === 'access';
  const response = await client.requestJson<{ result: unknown }>(access ? '/me/node-usage/access' : '/me/node-usage', {
    method: access ? 'GET' : 'POST', authenticated: true,
    ...(access ? {} : { body: params }), timeoutMs: 120_000,
  });
  return response.result;
}

export function createAwbNodeClient(): AwbHttpClient {
  // 员工工位作用域里（ADR-0028）连员工归属节点、带那张工位票
  const scoped = scopedEmployeeTicket();
  if (scoped) return new AwbHttpClient(() => scoped.ticket().endpoint, () => scoped.ticket().refresh());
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

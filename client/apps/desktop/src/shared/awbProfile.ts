/**
 * AWB connection profile (Workbench Server — Token + HTTP, not SSH).
 * Mirrors control/awbctl client-profile JSON.
 */

/**
 * Synthetic remoteHostId for sessions bound to Workbench Server.
 * Must never collide with real SSH host aliases from ~/.ssh/config.
 */
export const AWB_REMOTE_HOST_ID = 'awb';

/** Logical workdir for the operator's pre-provisioned `default` workspace. */
export const AWB_DEFAULT_WORKDIR = 'awb://default';

export function isAwbRemoteHostId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.trim() === AWB_REMOTE_HOST_ID;
}

/**
 * Claude `--resume` id only. Drops the desktop↔Server binding marker `awb:<sess>`
 * and other non-uuid placeholders so idle recreate cannot feed a fake resume.
 */
export function claudeResumeSessionId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const s = value.trim();
  if (!s) return undefined;
  if (s === '<pending>' || s === 'pending' || s === 'new') return undefined;
  if (s.startsWith('awb:')) return undefined;
  if (s.startsWith('resume_')) return undefined;
  if (s.startsWith('usage:')) return undefined;
  if (s.startsWith('sess_')) return undefined;
  return s;
}

/**
 * True only for an explicit default workspace name / `awb://default`.
 * Empty workdir is not default — `parseAwbWorkdir('')` falls back to the name
 * `"default"` for Server RPC, which must not leak into this predicate.
 */
export function isAwbDefaultWorkdir(workdir: string | null | undefined): boolean {
  const raw = (workdir ?? '').trim();
  if (!raw) return false;
  if (raw.startsWith('awb://')) {
    const rest = raw.slice('awb://'.length).replace(/^\/+/, '');
    return (rest.split(/[/\\]/)[0] || '') === 'default';
  }
  return raw === 'default';
}

/** workdir for AWB sessions: `awb://<workspaceName>` or plain workspace name. */
export function parseAwbWorkdir(workdir: string | null | undefined): string {
  const raw = (workdir ?? '').trim();
  if (!raw) return 'default';
  if (raw.startsWith('awb://')) {
    const rest = raw.slice('awb://'.length).replace(/^\/+/, '');
    return rest.split(/[/\\]/)[0] || 'default';
  }
  // bare workspace name (no path separators)
  if (!raw.includes('/') && !raw.includes('\\')) return raw;
  // path-like: use last segment as workspace name
  const parts = raw.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] || 'default';
}

/**
 * Split an AWB logical workdir into workspace name + sub-path (managed worktree).
 * `awb://ws/.cindy-worktrees/<name>` → `{ workspace: 'ws', rel: '.cindy-worktrees/<name>' }`.
 * Bare names / plain paths return `rel: ''`. Never emits `..` (segments are
 * split on `/` and `\`; only the first is the workspace, the rest is rel).
 */
export function parseAwbWorkdirParts(workdir: string | null | undefined): {
  workspace: string;
  rel: string;
} {
  const raw = (workdir ?? '').trim();
  if (!raw.startsWith('awb://')) {
    return { workspace: parseAwbWorkdir(raw), rel: '' };
  }
  const rest = raw.slice('awb://'.length).replace(/^\/+/, '').replace(/\/+$/, '');
  const segments = rest.split(/[/\\]/).filter(Boolean);
  if (segments.length === 0) return { workspace: 'default', rel: '' };
  return { workspace: segments[0], rel: segments.slice(1).join('/') };
}

export interface AwbClientProfile {
  serverUrl: string;
  accessToken: string;
  operator: string;
  displayName: string;
  /** 'login' = 账号登录会话；缺省 = 历史连接包（已下线，登录前需先登出清理）。 */
  kind?: 'login';
}

export interface AwbConnectionState {
  /** null = not configured */
  profile: AwbClientProfile | null;
  /** last successful whoami / health check epoch ms */
  lastOkAt: number | null;
  lastError: string | null;
}

export const DEFAULT_AWB_CONNECTION_STATE: AwbConnectionState = {
  profile: null,
  lastOkAt: null,
  lastError: null,
};

/**
 * Snapshot for renderer settings UI.
 * Product choice: accessToken is shown in full on the connection-pack panel
 * (operator-owned local client); tokenMasked remains for compact labels.
 */
export interface AwbPublicSnapshot {
  configured: boolean;
  serverUrl: string | null;
  operator: string | null;
  displayName: string | null;
  /** Full access token for settings detail / copy pack. */
  accessToken: string | null;
  /** Compact form (prefix…suffix) for one-line summaries. */
  tokenMasked: string | null;
  /** 'login' = 账号登录会话；null = 历史连接包（已下线）。 */
  sessionKind: 'login' | null;
  lastOkAt: number | null;
  lastError: string | null;
}

export function maskToken(token: string): string {
  if (!token) return '';
  if (token.length <= 10) return '••••';
  return `${token.slice(0, 6)}…${token.slice(-4)}`;
}

export function toPublicSnapshot(state: AwbConnectionState): AwbPublicSnapshot {
  const p = state.profile;
  if (!p) {
    return {
      configured: false,
      serverUrl: null,
      operator: null,
      displayName: null,
      accessToken: null,
      tokenMasked: null,
      sessionKind: null,
      lastOkAt: state.lastOkAt,
      lastError: state.lastError,
    };
  }
  return {
    configured: true,
    serverUrl: p.serverUrl,
    operator: p.operator,
    displayName: p.displayName,
    accessToken: p.accessToken,
    tokenMasked: maskToken(p.accessToken),
    sessionKind: p.kind === 'login' ? 'login' : null,
    lastOkAt: state.lastOkAt,
    lastError: state.lastError,
  };
}

/**
 * Accept either snake_case (awbctl export) or camelCase.
 *
 * Also accept the full `awbctl token issue --profile` envelope, which nests the
 * importable fields under `client_profile` / `clientProfile`.
 */
export function parseClientProfileJson(raw: unknown): AwbClientProfile {
  if (!raw || typeof raw !== 'object') {
    throw new Error('profile must be a JSON object');
  }
  const o = raw as Record<string, unknown>;
  const nested =
    (o.client_profile && typeof o.client_profile === 'object'
      ? (o.client_profile as Record<string, unknown>)
      : null) ||
    (o.clientProfile && typeof o.clientProfile === 'object'
      ? (o.clientProfile as Record<string, unknown>)
      : null);
  const src = nested ?? o;
  const serverUrl = String(src.server_url ?? src.serverUrl ?? '').trim().replace(/\/+$/, '');
  const accessToken = String(
    src.access_token ?? src.accessToken ?? o.access_token ?? o.accessToken ?? '',
  ).trim();
  const operator = String(src.operator ?? o.operator ?? '').trim();
  const displayName =
    String(src.display_name ?? src.displayName ?? o.display_name ?? o.displayName ?? operator).trim() ||
    operator;
  if (!serverUrl) throw new Error('server_url required');
  if (!/^https?:\/\//i.test(serverUrl)) throw new Error('server_url must be http(s) URL');
  if (!accessToken) throw new Error('access_token required');
  if (!operator) throw new Error('operator required');
  const kind = src.kind === 'login' ? ('login' as const) : undefined;
  return { serverUrl, accessToken, operator, displayName, ...(kind ? { kind } : {}) };
}

export function parseClientProfileText(text: string): AwbClientProfile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('invalid JSON');
  }
  return parseClientProfileJson(raw);
}

/** Shared, credential-free AWB session types. Credentials remain in desktop main. */

export const AWB_REMOTE_HOST_ID = 'awb';
export const AWB_DEFAULT_WORKDIR = 'awb://default';

export function isAwbRemoteHostId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.trim() === AWB_REMOTE_HOST_ID;
}

export function claudeResumeSessionId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const s = value.trim();
  if (!s || s === '<pending>' || s === 'pending' || s === 'new') return undefined;
  if (
    s.startsWith('awb:') ||
    s.startsWith('resume_') ||
    s.startsWith('usage:') ||
    s.startsWith('sess_')
  ) {
    return undefined;
  }
  return s;
}

export function isAwbDefaultWorkdir(workdir: string | null | undefined): boolean {
  const raw = (workdir ?? '').trim();
  if (!raw) return false;
  if (raw.startsWith('awb://')) {
    const rest = raw.slice('awb://'.length).replace(/^\/+/, '');
    return (rest.split(/[/\\]/)[0] || '') === 'default';
  }
  return raw === 'default';
}

export function parseAwbWorkdir(workdir: string | null | undefined): string {
  const raw = (workdir ?? '').trim();
  if (!raw) return 'default';
  if (raw.startsWith('awb://')) {
    const rest = raw.slice('awb://'.length).replace(/^\/+/, '');
    return rest.split(/[/\\]/)[0] || 'default';
  }
  if (!raw.includes('/') && !raw.includes('\\')) return raw;
  const parts = raw.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] || 'default';
}

export function parseAwbWorkdirParts(workdir: string | null | undefined): {
  workspace: string;
  rel: string;
} {
  const raw = (workdir ?? '').trim();
  if (!raw.startsWith('awb://')) return { workspace: parseAwbWorkdir(raw), rel: '' };
  const rest = raw.slice('awb://'.length).replace(/^\/+/, '').replace(/\/+$/, '');
  const segments = rest.split(/[/\\]/).filter(Boolean);
  if (segments.length === 0) return { workspace: 'default', rel: '' };
  return { workspace: segments[0], rel: segments.slice(1).join('/') };
}

export interface AwbPublicSnapshot {
  configured: boolean;
  user: string | null;
  operator: string | null;
  displayName: string | null;
  nodeId: string | null;
  controlPlaneUrl: string;
  controlExpiresAt: number | null;
  nodeExpiresAt: number | null;
  lastOkAt: number | null;
  lastError: string | null;
}

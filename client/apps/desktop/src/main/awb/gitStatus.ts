/**
 * AWB git_status RPC adapter for file-tree decorations.
 *
 * Porcelain kind map only — no diffs. Failures collapse to an empty result
 * so the explorer never depends on this call.
 */

import { parseAwbWorkdirParts } from '../../shared/awbProfile.js';
import { createLogger } from '../logger.js';
import { createAwbNodeClient } from './controlPlane.js';
import { readAwbSessionCredentials } from './store.js';

const log = createLogger('awb/gitStatus');

export const GIT_DECORATION_KINDS = [
  'untracked',
  'added',
  'modified',
  'deleted',
  'renamed',
] as const;

export type GitDecorationKind = (typeof GIT_DECORATION_KINDS)[number];

export interface AwbGitStatusFile {
  path: string;
  kind: GitDecorationKind;
}

export interface AwbGitStatusResult {
  isGitRepo: boolean;
  files: AwbGitStatusFile[];
  truncated: boolean;
}

const EMPTY: AwbGitStatusResult = { isGitRepo: false, files: [], truncated: false };

function asKind(raw: unknown): GitDecorationKind | null {
  return GIT_DECORATION_KINDS.includes(raw as GitDecorationKind)
    ? (raw as GitDecorationKind)
    : null;
}

export async function awbGitStatus(workdir: string): Promise<AwbGitStatusResult> {
  if (!readAwbSessionCredentials()) return EMPTY;
  const scope = parseAwbWorkdirParts(workdir);
  try {
    const client = createAwbNodeClient();
    const res = await client.rpc<{
      is_git_repo?: boolean;
      files?: Array<{ path?: string; kind?: string }>;
      truncated?: boolean;
    }>('git_status', {
      workspace: scope.workspace,
      cwd: scope.rel || undefined,
    });
    const files: AwbGitStatusFile[] = [];
    for (const row of Array.isArray(res?.files) ? res.files : []) {
      const path = typeof row?.path === 'string' ? row.path.replace(/\\/g, '/').replace(/^\/+/, '') : '';
      const kind = asKind(row?.kind);
      if (!path || !kind) continue;
      files.push({ path, kind });
    }
    return {
      isGitRepo: Boolean(res?.is_git_repo),
      files,
      truncated: Boolean(res?.truncated),
    };
  } catch (err) {
    log.warn('git_status failed', { workdir, error: String(err) });
    return EMPTY;
  }
}

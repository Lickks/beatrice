/**
 * AWB worktree adapter — git worktree lifecycle over Beatrice Server RPC.
 *
 * AWB workspaces live on the Server, so the desktop cannot run `git worktree
 * add` locally against `awb://…` logical paths. These helpers mirror the local
 * WorktreeManager IPC contract (DetectCwdResp / ListBranchesResp / SuggestNameResp
 * / CreateWorktreeResp / WorktreeMeta) but execute on the Server via the new
 * `worktree_*` RPC methods, mapping the Server physical path back to the AWB
 * logical path (`awb://<ws>/.cindy-worktrees/<name>`) for desktop-side storage.
 *
 * Routing rule: when `worktree:*` IPC input (cwd / baseRepo) is Server-side
 * (`awb://` workspace or `ssh://` project), `main/worktree/index.ts` dispatches
 * here instead of the local WorktreeManager. Desktop-local paths and
 * device-link keep the local WorktreeManager behavior.
 *
 * SSH projects reach here only to be turned away: their repository lives on the
 * remote machine, which neither the desktop nor the Server can run
 * `git worktree` against. Letting them fall through to the local WorktreeManager
 * would run git against a desktop path that does not exist.
 */

import {
  AWB_REMOTE_HOST_ID,
  isAwbBackedWorkdir,
  isAwbRemoteHostId,
  parseAwbWorkdir,
  parseAwbWorkdirParts,
  SSH_WORKDIR_SCHEME,
} from '../../shared/awbProfile';
import type {
  CreateWorktreeReq,
  CreateWorktreeResp,
  DetectCwdResp,
  ListBranchesResp,
  SuggestNameResp,
  WorktreeMeta,
  WorktreeError,
} from '../worktree/types';
import { createLogger } from '../logger';
import { AwbHttpClient, AwbHttpError } from './httpClient';
import { createAwbNodeClient } from './controlPlane';
import * as worktreeStore from '../worktree/worktreeStore';
import { readAwbSessionCredentials } from './store';

const log = createLogger('awb/worktree');

/** True when a worktree IPC input lives on the Server rather than this desktop. */
export function isAwbWorktreeInput(input: string | null | undefined): boolean {
  // `awb://` 工作区与 `ssh://` 项目都在 Server 侧,本机 git 对两者都跑不通。
  return isAwbBackedWorkdir(input);
}

/** SSH 项目的仓库在远程机器上,桌面与 Server 都够不到它去建 worktree。 */
function isSshProjectInput(input: string | null | undefined): boolean {
  return typeof input === 'string' && input.trim().startsWith(SSH_WORKDIR_SCHEME);
}

const SSH_PROJECT_WORKTREE_MESSAGE =
  'SSH 项目的仓库在那台远程机器上,Beatrice 无法为它创建 worktree。请直接在远程机器上建 worktree,或改用 AWB 工作区项目。';

function requireAwbClient(): AwbHttpClient {
  const p = readAwbSessionCredentials();
  if (!p) throw new AwbHttpError('AWB session not configured', 'not_configured');
  return createAwbNodeClient();
}

/** Map a Server RPC failure onto the desktop WorktreeError contract. */
function toWorktreeError(err: unknown): WorktreeError {
  if (err instanceof AwbHttpError) {
    const code = String(err.code || '').toLowerCase();
    const kind: WorktreeError['kind'] =
      code === 'not_a_git_repo'
        ? 'not-a-git-repo'
        : code === 'git_not_installed'
          ? 'git-not-installed'
          : 'unknown';
    return { kind, message: err.message };
  }
  return {
    kind: 'unknown',
    message: err instanceof Error ? err.message : String(err),
  };
}

/**
 * Detect AWB workspace git eligibility (`worktree:detect-cwd` for `awb://` cwd).
 * The Server returns the physical repo root; we expose the *logical* repo root
 * (`awb://<ws>`) so the rest of the desktop worktree flow keeps working with
 * logical paths (branch list / suggest / create all re-dispatch on `awb://`).
 */
export async function awbDetectCwd(cwd: string): Promise<DetectCwdResp> {
  // SSH 项目:报「不是 git 仓库」,界面据此不提供 worktree 入口。不能拿它的 scratch
  // 工作区去探测 —— 那个目录跟用户的远程仓库不是一回事,探出来的分支会张冠李戴。
  if (isSshProjectInput(cwd)) {
    return {
      isGitRepo: false,
      isInsideWorktree: false,
      gitInstalled: true,
      supportsRecoveryKeyDiscard: false,
    };
  }
  const { workspace } = parseAwbWorkdirParts(cwd);
  const client = requireAwbClient();
  const res = await client.rpc<{
    is_git_repo?: boolean;
    is_inside_worktree?: boolean;
    git_installed?: boolean;
    current_branch?: string | null;
    repo_root?: string | null;
  }>('worktree_detect', { workspace });
  return {
    isGitRepo: res.is_git_repo === true,
    isInsideWorktree: res.is_inside_worktree === true,
    gitInstalled: res.git_installed !== false,
    currentBranch: res.current_branch || undefined,
    // Logical repo root: the workspace itself. A worktree session's baseRepo is
    // `awb://<ws>` — the Server creates worktrees under that workspace.
    repoRoot: res.is_git_repo ? `awb://${workspace}` : undefined,
    supportsRecoveryKeyDiscard: false,
  };
}

/**
 * Session-header git context for AWB (`remoteHostId=awb`).
 * Server has no SSH probe path; reuse worktree_detect and map HEAD to the
 * same GitHeadInfo shape local/SSH sessions already consume.
 */
export async function awbSessionGitContext(workdir: string | null | undefined): Promise<{
  workdir: string | null;
  head: { kind: 'branch' | 'detached'; branch: string | null; shortSha: string | null } | null;
  source: 'remote' | null;
}> {
  const raw = (workdir ?? '').trim();
  if (!raw) return { workdir: null, head: null, source: null };
  try {
    const detected = await awbDetectCwd(raw);
    if (!detected.isGitRepo) return { workdir: raw, head: null, source: 'remote' };
    const branch = detected.currentBranch?.trim() || '';
    return {
      workdir: raw,
      head: branch
        ? { kind: 'branch', branch, shortSha: null }
        : { kind: 'detached', branch: null, shortSha: 'HEAD' },
      source: 'remote',
    };
  } catch (err) {
    log.warn('[awb session git] detect failed', {
      workdir: raw,
      error: err instanceof Error ? err.message : String(err),
    });
    return { workdir: null, head: null, source: null };
  }
}

/** `worktree:list-branches` for `awb://` baseRepo. */
export async function awbListBranches(baseRepo: string): Promise<ListBranchesResp> {
  if (isSshProjectInput(baseRepo)) throw new Error(SSH_PROJECT_WORKTREE_MESSAGE);
  const { workspace } = parseAwbWorkdirParts(baseRepo);
  const client = requireAwbClient();
  const res = await client.rpc<{
    branches?: string[];
    current?: string;
  }>('worktree_branches', { workspace });
  return {
    branches: Array.isArray(res.branches) ? res.branches : [],
    current: res.current || '',
  };
}

/** `worktree:suggest-name` for `awb://` baseRepo. */
export async function awbSuggestName(baseRepo: string): Promise<SuggestNameResp> {
  if (isSshProjectInput(baseRepo)) throw new Error(SSH_PROJECT_WORKTREE_MESSAGE);
  const { workspace } = parseAwbWorkdirParts(baseRepo);
  const client = requireAwbClient();
  const res = await client.rpc<{ name?: string }>('worktree_suggest_name', { workspace });
  return { name: res.name || '' };
}

/**
 * `worktree:create` for `awb://` baseRepo.
 *
 * The Server creates `<ws>/.cindy-worktrees/<name>` on branch `beatrice/<name>` and
 * returns the physical path. We persist a WorktreeMeta keyed by desktop sessionId
 * (logical path + baseRepo) so badges / session view / recycle all keep working.
 */
export async function awbCreateWorktree(req: CreateWorktreeReq): Promise<CreateWorktreeResp> {
  if (isSshProjectInput(req.baseRepo)) {
    return { ok: false, error: { kind: 'unknown', message: SSH_PROJECT_WORKTREE_MESSAGE } };
  }
  const { workspace } = parseAwbWorkdirParts(req.baseRepo);
  const client = requireAwbClient();
  try {
    const res = await client.rpc<{
      name?: string;
      branch?: string;
      path?: string;
      base_repo?: string;
    }>('worktree_create', {
      workspace,
      name: req.name,
      source_branch: req.sourceBranch || 'HEAD',
    });
    if (!res.name || !res.branch) {
      return { ok: false, error: { kind: 'unknown', message: 'worktree 创建返回异常' } };
    }
    const name = res.name;
    const logicalPath = `awb://${workspace}/.cindy-worktrees/${name}`;
    const meta: WorktreeMeta = {
      sessionId: req.sessionId,
      name,
      path: logicalPath,
      baseRepo: `awb://${workspace}`,
      branch: res.branch,
      sourceBranch: req.sourceBranch || 'HEAD',
      createdAt: new Date().toISOString(),
      ephemeral: req.ephemeral ?? false,
    };
    await worktreeStore.set(req.sessionId, meta);
    return { ok: true, meta };
  } catch (err) {
    log.warn('[awb worktree create] failed', {
      workspace,
      error: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, error: toWorktreeError(err) };
  }
}

/**
 * Remove a managed AWB worktree (`worktree_remove` RPC). Called from the local
 * recycle chain when the registered meta.path is an AWB logical path — the
 * desktop cannot run git against it locally, so the Server does the removal.
 */
export async function awbRemoveWorktree(meta: Pick<WorktreeMeta, 'path'>): Promise<void> {
  const { workspace, rel } = parseAwbWorkdirParts(meta.path);
  const segments = rel.split('/').filter(Boolean);
  if (segments.length < 2 || segments[0] !== '.cindy-worktrees') {
    log.warn('[awb worktree remove] not a managed AWB worktree path', { path: meta.path });
    return;
  }
  const name = segments.slice(1).join('/');
  const client = requireAwbClient();
  try {
    await client.rpc<{ removed?: boolean }>('worktree_remove', { workspace, name });
  } catch (err) {
    log.warn('[awb worktree remove] RPC failed', {
      workspace,
      name,
      error: err instanceof Error ? err.message : String(err),
    });
    // Recycle is best-effort; surface the failure to the caller so it can decide.
    throw err;
  }
}

/** Re-export the AWB remote host identity helpers for the dispatch module. */
export { AWB_REMOTE_HOST_ID, isAwbRemoteHostId, parseAwbWorkdir };

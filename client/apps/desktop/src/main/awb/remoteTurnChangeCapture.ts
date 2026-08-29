/**
 * AWB remote turn-change capture — aligned with local turn-change-set semantics.
 *
 * Local path (turn-change-set/store.ts):
 *   begin → only register pending (no workspace scan)
 *   tool write with known path → captureKnownFileBefore(that path only)
 *   finalize → re-read only touched paths → unified diff
 *
 * AWB previously did full-workspace before/after snapshots on every send, which
 * blocked first-token by 20s+ on imported repos. That is retired.
 *
 * Remote Claude runs on Server cc-mgr; local PreToolUse hooks do not run.
 * Instead we observe streamed `tool_use` events on the desktop and grab a
 * per-path preimage via Server fs_read before the write is observed as done
 * (best-effort; races mark incomplete rather than blocking chat).
 */

import { createTwoFilesPatch } from 'diff';

import type { AgentEvent } from '@cindy/maker-core';

import { createLogger } from '../logger.js';
import {
  beginLogicalTurnChangeSetWorkspace,
  ingestRemoteTurnChangeSet,
  type TurnChangeSetWorkspaceLease,
} from '../turn-change-set/store.js';
import type { TurnChangeIncompleteReason } from '../../shared/turnChangeSet.js';
import { TURN_CHANGE_SET_MAX_DIFF_BYTES } from '../../shared/turnChangeSet.js';
import { detectSensitivePath } from '../security/sensitivePath.js';
import { awbAttachmentWorkdir } from '../../shared/awbProfile.js';
import { awbReadFile, parseAwbWorkdir } from './fsBridge.js';
import {
  captureAwbCredentialsContext,
  isAwbCredentialsIdentityCurrent,
  readAwbSessionCredentials,
  type AwbCredentialsContext,
} from './store.js';

const log = createLogger('awb/remote-turn-change');

const MAX_CAPTURED_FILES = 200;
const MAX_CAPTURE_FILE_BYTES = 10 * 1024 * 1024;
const MAX_CAPTURE_TOTAL_BYTES = 12 * 1024 * 1024;

const KNOWN_WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const OPAQUE_WRITE_TOOLS = new Set(['Bash']);

interface CapturedAwbFile {
  relativePath: string;
  beforeExists: boolean;
  beforeText: string;
}

interface PendingAwbCapture {
  sessionId: string;
  workdir: string;
  workspaceName: string;
  anchorClientId: string;
  createdAt: number;
  generation: number;
  credentialsContext: AwbCredentialsContext;
  workspaceLease: TurnChangeSetWorkspaceLease | null;
  capturedFiles: Map<string, CapturedAwbFile>;
  captureTasks: Map<string, Promise<void>>;
  capturedBytes: number;
  incompleteReasons: Set<TurnChangeIncompleteReason>;
  finalized: boolean;
}

const pendingBySession = new Map<string, PendingAwbCapture>();
const generationBySession = new Map<string, number>();

function logicalWorkspaceKey(
  credentials: { nodeId: string; operator: string },
  workdir: string,
): string {
  const server = credentials.nodeId.trim().toLocaleLowerCase('en-US');
  const operator = credentials.operator.trim().toLocaleLowerCase('en-US');
  // ssh:// 项目要先换算成 Server 上的 scratch 工作区名, 否则不同主机上的同名目录
  // (`ssh://a/srv/app` 与 `ssh://b/srv/app`)会撞成同一个逻辑工作区。
  const normalized = awbAttachmentWorkdir(workdir, null) ?? workdir ?? 'default';
  return `${server}\0${operator}\0${parseAwbWorkdir(normalized)}`;
}

function resolveAwbWorkdir(workDir: string | null | undefined): string {
  const raw = typeof workDir === 'string' && workDir.trim() ? workDir.trim() : 'default';
  if (raw.startsWith('awb://')) return raw;
  // `ssh://host/dir` 项目在 Server 上跑在 scratch 工作区(`awb://ssh-<slug>`)里 ——
  // 原样解析会取路径最后一段当工作区名, 读到别的工作区(或 404)。
  const sshScratch = awbAttachmentWorkdir(raw, null);
  if (sshScratch) return sshScratch;
  return `awb://${parseAwbWorkdir(raw)}`;
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function normalizeWorkspaceRelativePath(workdir: string, targetPath: string): string | null {
  const raw = targetPath.replace(/\\/g, '/').trim();
  if (!raw || raw.includes('\0')) return null;

  // Absolute Server paths: strip known workspace roots when present.
  const ws = parseAwbWorkdir(workdir);
  const markers = [`/workspaces/${ws}/`, `/workspaces/${ws}`];
  for (const marker of markers) {
    const idx = raw.indexOf(marker);
    if (idx >= 0) {
      const rest = raw.slice(idx + marker.length).replace(/^\/+/, '');
      return rest || null;
    }
  }

  // awb://name/rel → rel
  if (raw.startsWith('awb://')) {
    const rest = raw.slice('awb://'.length).replace(/^\/+/, '');
    const slash = rest.indexOf('/');
    if (slash < 0) return null;
    return rest.slice(slash + 1) || null;
  }

  // Relative path (Claude often passes cwd-relative).
  const rel = raw.replace(/^\.\/+/, '').replace(/^\/+/, '');
  if (!rel || rel.split('/').some((p) => p === '..')) return null;
  return rel;
}

function addIncomplete(pending: PendingAwbCapture, reason: TurnChangeIncompleteReason): void {
  pending.incompleteReasons.add(reason);
}

async function readAwbTextForCapture(
  workdir: string,
  relativePath: string,
  remainingBytes: number,
): Promise<{ exists: boolean; text: string } | TurnChangeIncompleteReason> {
  try {
    const file = await awbReadFile(workdir, relativePath);
    const text = typeof file.content === 'string' ? file.content : String(file.content ?? '');
    const size = typeof file.size === 'number' ? file.size : byteLength(text);
    if (size > MAX_CAPTURE_FILE_BYTES || byteLength(text) > MAX_CAPTURE_FILE_BYTES) {
      return 'file-too-large';
    }
    if (byteLength(text) > remainingBytes) return 'diff-too-large';
    // Reject obvious binary (NUL).
    if (text.includes('\0')) return 'binary-file';
    return { exists: true, text };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code =
      err && typeof err === 'object' && 'code' in err
        ? String((err as { code?: unknown }).code ?? '')
        : '';
    if (code === 'NOT_FOUND' || /not found|no such file|ENOENT/i.test(msg)) {
      return { exists: false, text: '' };
    }
    return 'read-failed';
  }
}

/**
 * Register a product turn for AWB. Does NOT scan the workspace.
 * Mirrors local beginTurnChangeSet: identity only.
 */
export async function beginAwbRemoteTurnChangeCapture(opts: {
  sessionId: string;
  workDir: string | null | undefined;
  anchorClientId: string;
}): Promise<void> {
  const workdir = resolveAwbWorkdir(opts.workDir);
  const credentials = readAwbSessionCredentials();
  if (!credentials) {
    log.warn('AWB remote turn-change skipped (no session credentials)', { sessionId: opts.sessionId });
    return;
  }
  let credentialsContext: AwbCredentialsContext;
  try {
    credentialsContext = captureAwbCredentialsContext();
  } catch (err) {
    log.warn('AWB remote turn-change skipped (credentials context)', {
      sessionId: opts.sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
    return;
  }

  const prev = pendingBySession.get(opts.sessionId);
  if (prev) {
    prev.workspaceLease?.finish();
    pendingBySession.delete(opts.sessionId);
  }

  const generation = (generationBySession.get(opts.sessionId) ?? 0) + 1;
  generationBySession.set(opts.sessionId, generation);

  const workspaceLease = beginLogicalTurnChangeSetWorkspace(
    logicalWorkspaceKey(credentials, workdir),
    opts.sessionId,
  );

  pendingBySession.set(opts.sessionId, {
    sessionId: opts.sessionId,
    workdir,
    workspaceName: parseAwbWorkdir(workdir),
    anchorClientId: opts.anchorClientId,
    createdAt: Date.now(),
    generation,
    credentialsContext,
    workspaceLease,
    capturedFiles: new Map(),
    captureTasks: new Map(),
    capturedBytes: 0,
    incompleteReasons: new Set(),
    finalized: false,
  });
}

/**
 * Capture preimage for a known write tool (Write/Edit/…). Prefer calling this
 * from remote canUseTool / approval (before the tool runs). Streamed tool_use
 * is a secondary path when permission mode never prompts.
 *
 * Returns a Promise that settles when preimage I/O for this intent finishes
 * (callers on the canUseTool path should await so Write sees true before-state).
 */
export function noteAwbRemoteToolIntent(
  sessionId: string,
  toolName: string,
  toolInput: Record<string, unknown> | undefined,
): Promise<void> {
  const pending = pendingBySession.get(sessionId);
  if (!pending || pending.finalized) return Promise.resolve();
  if (!toolName) return Promise.resolve();

  if (OPAQUE_WRITE_TOOLS.has(toolName) || toolName.startsWith('mcp__')) {
    addIncomplete(pending, 'opaque-tool');
    return Promise.resolve();
  }
  if (!KNOWN_WRITE_TOOLS.has(toolName)) return Promise.resolve();

  const input = toolInput ?? {};
  const targetPath = ['file_path', 'path', 'notebook_path']
    .map((key) => input[key])
    .find((value): value is string => typeof value === 'string' && value.length > 0);
  if (!targetPath) {
    // MultiEdit may only list paths under edits[]; try that.
    const edits = input.edits;
    if (Array.isArray(edits)) {
      const tasks: Promise<void>[] = [];
      for (const edit of edits) {
        if (!edit || typeof edit !== 'object') continue;
        const p =
          (edit as Record<string, unknown>).file_path ?? (edit as Record<string, unknown>).path;
        if (typeof p === 'string' && p.length > 0) {
          tasks.push(captureAwbKnownFileBefore(pending, p));
        }
      }
      return Promise.all(tasks).then(() => undefined);
    }
    addIncomplete(pending, 'opaque-tool');
    return Promise.resolve();
  }

  return captureAwbKnownFileBefore(pending, targetPath);
}

/**
 * Observe a streamed agent event. On Write/Edit tool_use, capture that path's
 * preimage (best-effort). Prefer noteAwbRemoteToolIntent from canUseTool when available.
 */
export function noteAwbRemoteAgentEvent(sessionId: string, event: AgentEvent): void {
  if (event.type !== 'tool_use') return;
  const data = event.data as {
    toolName?: unknown;
    input?: unknown;
  } | null;
  const toolName = typeof data?.toolName === 'string' ? data.toolName : '';
  const input =
    data?.input && typeof data.input === 'object' && !Array.isArray(data.input)
      ? (data.input as Record<string, unknown>)
      : undefined;
  void noteAwbRemoteToolIntent(sessionId, toolName, input);
}

async function captureAwbKnownFileBefore(
  pending: PendingAwbCapture,
  targetPath: string,
): Promise<void> {
  if (pending.finalized) return;
  const relativePath = normalizeWorkspaceRelativePath(pending.workdir, targetPath);
  if (!relativePath) {
    addIncomplete(pending, 'outside-workspace');
    return;
  }
  if (detectSensitivePath(relativePath, { allowEnvTemplates: true })) {
    addIncomplete(pending, 'sensitive-file');
    return;
  }
  if (pending.capturedFiles.has(relativePath)) return;
  const inFlight = pending.captureTasks.get(relativePath);
  if (inFlight) return inFlight;

  const generation = pending.generation;
  const task = (async () => {
    if (pending.capturedFiles.size >= MAX_CAPTURED_FILES) {
      addIncomplete(pending, 'diff-too-large');
      return;
    }
    const remaining = MAX_CAPTURE_TOTAL_BYTES - pending.capturedBytes;
    if (remaining <= 0) {
      addIncomplete(pending, 'diff-too-large');
      return;
    }
    const before = await readAwbTextForCapture(pending.workdir, relativePath, remaining);
    // Drop if this pending was replaced or finalized while reading.
    const current = pendingBySession.get(pending.sessionId);
    if (!current || current.generation !== generation || current.finalized) return;
    if (typeof before === 'string') {
      addIncomplete(current, before);
      return;
    }
    const bytes = byteLength(before.text);
    if (current.capturedBytes + bytes > MAX_CAPTURE_TOTAL_BYTES) {
      addIncomplete(current, 'diff-too-large');
      return;
    }
    current.capturedFiles.set(relativePath, {
      relativePath,
      beforeExists: before.exists,
      beforeText: before.text,
    });
    current.capturedBytes += bytes;
  })().finally(() => {
    const current = pendingBySession.get(pending.sessionId);
    if (current && current.generation === generation) {
      current.captureTasks.delete(relativePath);
    }
  });

  pending.captureTasks.set(relativePath, task);
  return task;
}

function createCapturedFilePatch(
  file: CapturedAwbFile,
  afterExists: boolean,
  afterText: string,
): string {
  const oldName = file.beforeExists ? `a/${file.relativePath}` : '/dev/null';
  const newName = afterExists ? `b/${file.relativePath}` : '/dev/null';
  const mode =
    !file.beforeExists && afterExists
      ? 'new file mode 100644\n'
      : file.beforeExists && !afterExists
        ? 'deleted file mode 100644\n'
        : '';
  return [
    `diff --git a/${file.relativePath} b/${file.relativePath}\n`,
    mode,
    createTwoFilesPatch(oldName, newName, file.beforeText, afterText, '', '', { context: 3 }),
  ].join('');
}

async function buildCapturedPatch(pending: PendingAwbCapture): Promise<string> {
  await Promise.all([...pending.captureTasks.values()]);
  let unifiedDiff = '';
  for (const file of pending.capturedFiles.values()) {
    const remaining = MAX_CAPTURE_TOTAL_BYTES;
    const after = await readAwbTextForCapture(pending.workdir, file.relativePath, remaining);
    if (typeof after === 'string') {
      addIncomplete(pending, after);
      continue;
    }
    if (file.beforeExists === after.exists && file.beforeText === after.text) continue;
    const nextPatch = createCapturedFilePatch(file, after.exists, after.text);
    if (byteLength(unifiedDiff) + byteLength(nextPatch) > TURN_CHANGE_SET_MAX_DIFF_BYTES) {
      addIncomplete(pending, 'diff-too-large');
      break;
    }
    unifiedDiff += nextPatch;
  }
  return unifiedDiff;
}

/**
 * Finish the AWB capture after the product turn ends. Only re-reads paths that
 * were preimaged on tool_use (original local semantics).
 */
export async function finalizeAwbRemoteTurnChangeCapture(
  sessionId: string,
  terminalState: 'complete' | 'partial',
  providerTurnId?: string | null,
): Promise<void> {
  const pending = pendingBySession.get(sessionId);
  if (!pending || pending.finalized) return;
  pending.finalized = true;
  pendingBySession.delete(sessionId);

  // 身份闸(operator + node)而非 generation:node token 每 15 分钟续期一次,按
  // generation 判会把跨越续期的长回合整轮丢掉 —— 用户看到的是"明明编辑了,消息
  // 末尾的改动文件列表却是空的"。真换账号才丢:AWB 的 workspace 路径随身份变,
  // 换人之后 after 读到的是另一个账号同名 workspace 的内容,不能落进旧会话。
  if (!isAwbCredentialsIdentityCurrent(pending.credentialsContext)) {
    pending.workspaceLease?.finish();
    return;
  }

  try {
    if (terminalState === 'partial') addIncomplete(pending, 'turn-failed');
    const unifiedDiff = await buildCapturedPatch(pending);
    if (!isAwbCredentialsIdentityCurrent(pending.credentialsContext)) {
      pending.workspaceLease?.finish();
      return;
    }
    const concurrencyReasons = pending.workspaceLease?.finish() ?? [];
    pending.workspaceLease = null;
    const incompleteReasons = [...new Set([...pending.incompleteReasons, ...concurrencyReasons])];

    // Same empty-card filter as local store: no files and only turn-failed /
    // concurrent-workspace → nothing to persist.
    if (
      !unifiedDiff &&
      incompleteReasons.every(
        (reason) => reason === 'turn-failed' || reason === 'concurrent-workspace',
      )
    ) {
      return;
    }

    await ingestRemoteTurnChangeSet({
      sessionId,
      anchorClientId: pending.anchorClientId,
      provider: 'claude-code',
      providerTurnId: providerTurnId ?? null,
      cwd: pending.workdir,
      createdAt: pending.createdAt,
      terminalState,
      unifiedDiff,
      incompleteReasons,
    });
  } catch (err) {
    pending.workspaceLease?.finish();
    log.warn('AWB remote turn-change finalize failed', {
      sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Drop an unfinished capture (session teardown / replacement). */
export function clearAwbRemoteTurnChangeCapture(sessionId: string): void {
  const pending = pendingBySession.get(sessionId);
  if (!pending) return;
  pending.finalized = true;
  pending.workspaceLease?.finish();
  pendingBySession.delete(sessionId);
}

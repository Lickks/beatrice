/**
 * Import a local directory tree into a new AWB workspace (content at workspace root).
 *
 * Pipeline: local walk → zip pack → single /fs/upload → server fs_extract_archive.
 * Avoids N-roundtrip per-file multipart which is painfully slow for large trees.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { WebContents } from 'electron';

import {
  awbEnsureWorkspaceNamed,
  awbExtractArchive,
  awbUploadBytes,
  getAwbClientOrThrow,
} from './fsBridge.js';
import {
  awbTempArchiveRelPath,
  FOLDER_ZIP_PROJECT_SKIP_DIR_NAMES,
  packLocalFolderToZip,
} from './folderZip.js';
import { createLogger } from '../logger.js';

const log = createLogger('awb-import-local');

export const AWB_IMPORT_PROGRESS_CHANNEL = 'awb:import-local-folder-progress';

const DEFAULT_MAX_FILES = 5000;
const HARD_MAX_FILES = 20_000;

export type AwbImportLocalFolderProgress = {
  importId: string;
  phase: 'planning' | 'packing' | 'uploading' | 'extracting' | 'done' | 'error';
  workspaceName?: string;
  totalFiles?: number;
  totalBytes?: number;
  completedFiles?: number;
  completedBytes?: number;
  currentPath?: string | null;
  message?: string;
  errors?: Array<{ localPath: string; message: string }>;
};

export type AwbImportLocalFolderResult = {
  ok: true;
  workspaceName: string;
  workingDir: string;
  uploaded: Array<{ relPath: string; size: number }>;
  errors: Array<{ localPath: string; message: string }>;
  totalFiles: number;
  totalBytes: number;
};

export type AwbImportLocalFolderInput = {
  localPath: string;
  /** Optional progress correlation id for renderer listeners. */
  importId?: string;
  maxFiles?: number;
  /** Preferred workspace name; defaults to sanitized basename. */
  preferredName?: string;
};

/** Sanitize a folder basename into a server workspace name. */
export function sanitizeWorkspaceName(raw: string): string {
  const base = raw
    .normalize('NFKC')
    .trim()
    .replace(/[\\/]+/g, '-')
    .replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.\-]+|[.\-]+$/g, '')
    .slice(0, 64);
  return base || 'project';
}

async function listExistingWorkspaceNames(): Promise<Set<string>> {
  const client = getAwbClientOrThrow();
  const listed = await client.rpc<{ workspaces?: Array<{ name?: string }> }>('workspace_list');
  const names = new Set<string>();
  for (const w of listed.workspaces ?? []) {
    if (typeof w?.name === 'string' && w.name.trim()) names.add(w.name.trim());
  }
  return names;
}

/** Pick unique name: base, base-2, base-3… */
export async function allocateUniqueWorkspaceName(preferred: string): Promise<string> {
  const base = sanitizeWorkspaceName(preferred);
  const existing = await listExistingWorkspaceNames();
  if (!existing.has(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base}-${i}`.slice(0, 64);
    if (!existing.has(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`.slice(0, 64);
}

function emitProgress(
  sender: WebContents | null | undefined,
  payload: AwbImportLocalFolderProgress,
): void {
  if (!sender || sender.isDestroyed()) return;
  try {
    sender.send(AWB_IMPORT_PROGRESS_CHANNEL, payload);
  } catch {
    // ignore
  }
}

/**
 * Import local folder contents into a brand-new AWB workspace (unique name).
 * Content lands at workspace root (no extra basename nesting).
 */
export async function importLocalFolderAsWorkspace(
  input: AwbImportLocalFolderInput,
  sender?: WebContents | null,
): Promise<AwbImportLocalFolderResult> {
  const localPath = typeof input.localPath === 'string' ? input.localPath.trim() : '';
  if (!localPath) {
    throw Object.assign(new Error('localPath required'), { code: 'INVALID_PARAMS' });
  }

  const importId =
    typeof input.importId === 'string' && input.importId.trim()
      ? input.importId.trim()
      : `import-${Date.now().toString(36)}`;

  const maxFiles = Math.max(
    1,
    Math.min(Number(input.maxFiles) || DEFAULT_MAX_FILES, HARD_MAX_FILES),
  );

  let st;
  try {
    st = await fs.stat(localPath);
  } catch (err) {
    throw Object.assign(
      new Error(err instanceof Error ? err.message : `cannot access ${localPath}`),
      { code: 'NOT_FOUND' },
    );
  }
  if (!st.isDirectory()) {
    throw Object.assign(new Error('localPath must be a directory'), {
      code: 'INVALID_PARAMS',
    });
  }

  emitProgress(sender, { importId, phase: 'planning', message: 'planning upload' });

  const preferred =
    (typeof input.preferredName === 'string' && input.preferredName.trim()) ||
    path.basename(localPath);
  const workspaceName = await allocateUniqueWorkspaceName(preferred);
  const workingDir = `awb://${workspaceName}`;

  await awbEnsureWorkspaceNamed(workspaceName);

  emitProgress(sender, {
    importId,
    phase: 'packing',
    workspaceName,
    message: 'packing local folder',
    currentPath: path.basename(localPath),
  });

  const packed = await packLocalFolderToZip(localPath, {
    maxFiles,
    skipDirNames: FOLDER_ZIP_PROJECT_SKIP_DIR_NAMES,
  });
  const errors = [...packed.errors];
  const totalFiles = packed.files.length;
  const totalBytes = packed.totalUncompressedBytes;

  log.info('import pack result', {
    localPath,
    workspaceName,
    files: totalFiles,
    emptyDirs: packed.emptyDirs.length,
    skipped: packed.skipped.length,
    zipBytes: packed.buffer.byteLength,
  });

  if (totalFiles === 0 && packed.emptyDirs.length === 0) {
    // Empty project folder is valid: workspace already exists; nothing more to upload.
    if (packed.skipped.length > 0) {
      errors.push({
        localPath,
        message:
          `empty workspace created; skipped ${packed.skipped.length} ` +
          `(${packed.skipped
            .slice(0, 5)
            .map((s) => s.reason)
            .join('; ')})`,
      });
    }
    emitProgress(sender, {
      importId,
      phase: 'done',
      workspaceName,
      totalFiles: 0,
      totalBytes: 0,
      completedFiles: 0,
      completedBytes: 0,
      currentPath: null,
      errors: [...errors],
      message: 'empty folder imported as workspace',
    });
    return {
      ok: true,
      workspaceName,
      workingDir,
      uploaded: [],
      errors,
      totalFiles: 0,
      totalBytes: 0,
    };
  }

  const archiveRel = awbTempArchiveRelPath(workspaceName);
  emitProgress(sender, {
    importId,
    phase: 'uploading',
    workspaceName,
    totalFiles,
    totalBytes,
    completedFiles: 0,
    completedBytes: 0,
    currentPath: archiveRel,
    message: `uploading packed archive (${packed.buffer.byteLength} bytes)`,
    errors: [...errors],
  });

  await awbUploadBytes(
    workingDir,
    archiveRel,
    packed.buffer,
    path.basename(archiveRel),
  );

  emitProgress(sender, {
    importId,
    phase: 'extracting',
    workspaceName,
    totalFiles,
    totalBytes,
    completedFiles: 0,
    completedBytes: 0,
    currentPath: archiveRel,
    message: 'extracting on server',
    errors: [...errors],
  });

  // dest_prefix empty → extract at workspace root (project import semantics).
  const extracted = await awbExtractArchive(workingDir, archiveRel, {
    destPrefix: '',
    deleteArchive: true,
  });

  const uploaded = packed.files.map((f) => ({ relPath: f.zipPath, size: f.size }));
  // Also surface empty dirs in the result list (size 0) so callers can expand tree.
  for (const dir of packed.emptyDirs) {
    uploaded.push({ relPath: dir, size: 0 });
  }

  log.info('import local folder done (zip pipeline)', {
    workspaceName,
    files: totalFiles,
    emptyDirs: packed.emptyDirs.length,
    zipBytes: packed.buffer.byteLength,
    extracted: extracted.extracted,
    errors: errors.length,
  });

  emitProgress(sender, {
    importId,
    phase: 'done',
    workspaceName,
    totalFiles,
    totalBytes,
    completedFiles: totalFiles,
    completedBytes: totalBytes,
    currentPath: null,
    message: `extracted ${extracted.extracted} entries`,
    errors: [...errors],
  });

  return {
    ok: true,
    workspaceName,
    workingDir,
    uploaded,
    errors,
    totalFiles,
    totalBytes,
  };
}

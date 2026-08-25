/**
 * Pack a local directory into a zip buffer for AWB folder upload.
 *
 * Zip entry paths are relative to the directory root (no top-level basename),
 * so the server can nest them under destPrefix = destDir/<folderName>.
 *
 * Walk uses fs.stat (not only Dirent.isFile/isDirectory) so Windows reparse
 * points / OneDrive placeholders / junctions still get classified correctly.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Dirent } from 'node:fs';
import JSZip from 'jszip';

import { getAwbUploadMaxBytes } from './fsBridge.js';
import { createLogger } from '../logger.js';

const log = createLogger('awb-folder-zip');

/**
 * Heavy trees skipped for "import project as workspace" only.
 * File-browser folder upload should NOT use this full set — uploading a
 * `dist/` or `build/` folder is a legitimate user action.
 *
 * NOTE: `.git` is intentionally NOT in this set — importing a project keeps its
 * git history so the Server workspace is a real git repo and the desktop
 * branch + worktree isolation flow (worktree_detect / create) can work against
 * it. Cost: larger uploads.
 */
export const FOLDER_ZIP_PROJECT_SKIP_DIR_NAMES = new Set([
  'node_modules',
  '.venv',
  'venv',
  'target',
  'build',
  'dist',
  'out',
  '.next',
  '.turbo',
  '.vite',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.cache',
  'coverage',
]);

/**
 * Conservative defaults for file-browser "upload folder" / attachment staging.
 * `.git` is intentionally kept (same rationale as project import: the uploaded
 * tree stays a real git repo on the Server so branch/worktree isolation works);
 * `node_modules` is dropped to keep uploads reasonable.
 */
export const FOLDER_ZIP_UPLOAD_SKIP_DIR_NAMES = new Set(['node_modules']);

export const FOLDER_ZIP_SKIP_FILE_NAMES = new Set(['.DS_Store', 'Thumbs.db']);

/**
 * `.git` 内部可丢弃项(仅对 `.git` 一级子目录/文件生效):上传时跳过。
 * 必须保留 HEAD/config/refs/objects/packed-refs/index，否则服务端工作区不是可用 checkout。
 * reflog(logs)只影响误删恢复, hooks 不该随项目上传, 各种 *_HEAD 是本地临时状态。
 */
export const GIT_INTERNAL_SKIP_DIR_NAMES = new Set(['logs', 'hooks', 'worktrees']);
export const GIT_INTERNAL_SKIP_FILE_NAMES = new Set([
  'COMMIT_EDITMSG',
  'ORIG_HEAD',
  'MERGE_HEAD',
  'FETCH_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'BISECT_LOG',
  'description',
]);

/** A local file that exceeds the upload cap. */
export type OversizeEntry = { localPath: string; size: number };

/**
 * Thrown when packing hits a file (or produces an archive) over the upload cap.
 * Oversize input aborts the whole pack: a partially-packed tree would land on
 * the Server looking complete while silently missing files.
 */
export type FolderZipTooLargeError = Error & {
  code: 'FS_TOO_LARGE';
  /** Files over the per-file cap; empty when the packed archive itself is too big. */
  oversized: OversizeEntry[];
  limit: number;
  /** Packed archive size; set when the zip itself (not a single file) exceeded the cap. */
  packedBytes?: number;
};

export function createOversizeError(
  oversized: OversizeEntry[],
  limit: number,
): FolderZipTooLargeError {
  const names = oversized.map((o) => `${o.localPath} (${o.size} bytes)`).join(', ');
  return Object.assign(new Error(`file too large (max ${limit} bytes): ${names}`), {
    code: 'FS_TOO_LARGE' as const,
    oversized,
    limit,
  });
}

export function isFolderZipTooLargeError(err: unknown): err is FolderZipTooLargeError {
  return (
    err instanceof Error &&
    (err as { code?: unknown }).code === 'FS_TOO_LARGE' &&
    Array.isArray((err as { oversized?: unknown }).oversized)
  );
}

/** True when relBase is inside the `.git` directory (including `.git` itself). */
function isInsideGitDir(relBase: string): boolean {
  return relBase === '.git' || relBase.startsWith('.git/');
}

/** @deprecated use FOLDER_ZIP_PROJECT_SKIP_DIR_NAMES / FOLDER_ZIP_UPLOAD_SKIP_DIR_NAMES */
export const FOLDER_ZIP_SKIP_DIR_NAMES = FOLDER_ZIP_PROJECT_SKIP_DIR_NAMES;

export type FolderZipEntry = {
  localPath: string;
  /** Path inside the zip (posix, relative to folder root). */
  zipPath: string;
  size: number;
};

export type FolderZipResult = {
  buffer: Buffer;
  /** Files included in the zip (empty dirs are also materialised as zip dirs). */
  files: FolderZipEntry[];
  emptyDirs: string[];
  totalUncompressedBytes: number;
  /** Entries seen but skipped by name filters (for diagnostics / UI). */
  skipped: Array<{ localPath: string; reason: string }>;
  errors: Array<{ localPath: string; message: string }>;
};

export type PackLocalFolderOptions = {
  /** Soft cap on each individual file (default AWB upload max). */
  maxFileBytes?: number;
  /** Soft cap on resulting zip size (default AWB upload max). */
  maxZipBytes?: number;
  /**
   * Directory basenames to skip.
   * Default: project-import set. File-browser should pass FOLDER_ZIP_UPLOAD_SKIP_DIR_NAMES.
   */
  skipDirNames?: Set<string>;
  skipFileNames?: Set<string>;
};

async function walkForZip(
  dirAbs: string,
  relBase: string,
  files: FolderZipEntry[],
  emptyDirs: string[],
  skipped: Array<{ localPath: string; reason: string }>,
  errors: Array<{ localPath: string; message: string }>,
  maxFileBytes: number,
  skipDirNames: Set<string>,
  skipFileNames: Set<string>,
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dirAbs, { withFileTypes: true });
  } catch (err) {
    errors.push({
      localPath: dirAbs,
      message: err instanceof Error ? err.message : String(err),
    });
    return;
  }

  if (entries.length === 0) {
    if (relBase) emptyDirs.push(relBase);
    return;
  }

  let keptChild = false;
  for (const ent of entries) {
    const childAbs = path.join(dirAbs, ent.name);
    const childRel = relBase ? `${relBase}/${ent.name}` : ent.name;

    // Prefer Dirent fast-path, but fall back to stat — Windows cloud placeholders /
    // reparse points often report isFile()===false && isDirectory()===false.
    let isDir = ent.isDirectory();
    let isFile = ent.isFile();
    if (!isDir && !isFile) {
      try {
        const st = await fs.stat(childAbs);
        isDir = st.isDirectory();
        isFile = st.isFile();
      } catch (err) {
        errors.push({
          localPath: childAbs,
          message: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
    }

    if (isDir) {
      if (skipDirNames.has(ent.name)) {
        skipped.push({ localPath: childAbs, reason: `skipped directory: ${ent.name}` });
        continue;
      }
      // `.git` 内部可丢弃项(仅一级): reflog/hooks/worktrees 等。
      if (isInsideGitDir(relBase) && GIT_INTERNAL_SKIP_DIR_NAMES.has(ent.name)) {
        skipped.push({ localPath: childAbs, reason: `skipped .git entry: ${ent.name}` });
        continue;
      }
      const beforeFiles = files.length;
      const beforeEmpty = emptyDirs.length;
      await walkForZip(
        childAbs,
        childRel,
        files,
        emptyDirs,
        skipped,
        errors,
        maxFileBytes,
        skipDirNames,
        skipFileNames,
      );
      if (files.length > beforeFiles || emptyDirs.length > beforeEmpty) {
        keptChild = true;
      }
      continue;
    }

    if (!isFile) {
      skipped.push({ localPath: childAbs, reason: 'not a regular file' });
      continue;
    }
    if (skipFileNames.has(ent.name)) {
      skipped.push({ localPath: childAbs, reason: `skipped file: ${ent.name}` });
      continue;
    }
    // `.git` 内部可丢弃文件(仅一级): 各种 *_HEAD 临时文件。index 必须保留。
    if (isInsideGitDir(relBase) && GIT_INTERNAL_SKIP_FILE_NAMES.has(ent.name)) {
      skipped.push({ localPath: childAbs, reason: `skipped .git entry: ${ent.name}` });
      continue;
    }

    // Only the stat is guarded — the oversize throw below must propagate, not
    // get swallowed into `errors` (that was the silent-drop bug).
    let st;
    try {
      st = await fs.stat(childAbs);
    } catch (err) {
      errors.push({
        localPath: childAbs,
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (!st.isFile()) {
      skipped.push({ localPath: childAbs, reason: 'stat is not a regular file' });
      continue;
    }
    if (st.size > maxFileBytes) {
      throw createOversizeError([{ localPath: childAbs, size: st.size }], maxFileBytes);
    }
    files.push({ localPath: childAbs, zipPath: childRel, size: st.size });
    keptChild = true;
  }

  // Directory only had skippable / unreadable children → preserve as empty on server
  // only when it is not the walk root (relBase empty = folder root itself).
  if (!keptChild && relBase) {
    emptyDirs.push(relBase);
  }
}

/**
 * Walk + DEFLATE-pack a local folder. Entries are relative to the folder root.
 */
export async function packLocalFolderToZip(
  localDir: string,
  options: PackLocalFolderOptions = {},
): Promise<FolderZipResult> {
  // 上限默认跟随 Server 平台配置(upload.max_bytes), Web 管理端可改;
  // 传了显式值则优先。
  const serverMax = await getAwbUploadMaxBytes();
  const maxFileBytes = Number(options.maxFileBytes) || serverMax;
  const maxZipBytes = Number(options.maxZipBytes) || serverMax;
  const skipDirNames = options.skipDirNames ?? FOLDER_ZIP_PROJECT_SKIP_DIR_NAMES;
  const skipFileNames = options.skipFileNames ?? FOLDER_ZIP_SKIP_FILE_NAMES;

  const files: FolderZipEntry[] = [];
  const emptyDirs: string[] = [];
  const skipped: Array<{ localPath: string; reason: string }> = [];
  const errors: Array<{ localPath: string; message: string }> = [];

  await walkForZip(
    localDir,
    '',
    files,
    emptyDirs,
    skipped,
    errors,
    maxFileBytes,
    skipDirNames,
    skipFileNames,
  );

  const zip = new JSZip();
  for (const item of files) {
    const content = await fs.readFile(item.localPath);
    zip.file(item.zipPath, content, { createFolders: false });
  }
  for (const dir of emptyDirs) {
    // Explicit empty directory marker so server recreates the structure.
    zip.folder(dir);
  }

  // Always include a root marker when the folder is intentionally empty so the
  // archive is non-empty and extract path is exercised consistently.
  if (files.length === 0 && emptyDirs.length === 0) {
    // Leave zip empty; callers decide whether that's an error or empty mkdir.
  }

  const buffer = (await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  })) as Buffer;

  if (files.length > 0 && buffer.byteLength > maxZipBytes) {
    throw Object.assign(
      new Error(
        `packed folder too large (${buffer.byteLength} > ${maxZipBytes} bytes); ` +
          `exclude node_modules/build or upload fewer files`,
      ),
      {
        code: 'FS_TOO_LARGE' as const,
        oversized: [] as OversizeEntry[],
        limit: maxZipBytes,
        packedBytes: buffer.byteLength,
      },
    );
  }

  const totalUncompressedBytes = files.reduce((sum, f) => sum + f.size, 0);
  log.info('packed local folder', {
    localDir,
    files: files.length,
    emptyDirs: emptyDirs.length,
    skipped: skipped.length,
    errors: errors.length,
    zipBytes: buffer.byteLength,
    totalUncompressedBytes,
  });

  return {
    buffer,
    files,
    emptyDirs,
    totalUncompressedBytes,
    skipped,
    errors,
  };
}

/** Temp archive path under workspace (hidden, auto-deleted after extract). */
export function awbTempArchiveRelPath(label = 'folder'): string {
  const safe = label.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]+/g, '-').slice(0, 40) || 'folder';
  const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return `.awb-upload-tmp/${safe}-${stamp}.zip`;
}

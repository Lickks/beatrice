/**
 * Team 模式 IPC：渲染进程只经这里访问控制面 `/team/v1/...`。
 *
 * - `team:request`(method, path, body)  → 服务端 `result`
 * - `team:upload`(spaceId, {filePath} | {filename, contentType, base64}) → blob 视图
 * - `team:uploadFolder`(spaceId, folderPath) → 本机文件夹打成 zip（同「导入本机文件夹」的跳过规则）传成 blob
 * - `team:openBlob`(blobId, filename)   → 下载到临时目录并用系统程序打开
 * - `team:events:start`()               → 开实时流，之后收 `team:event`
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ipcMain, shell } from 'electron';

import {
  cleanupPackedFolderArchive,
  FOLDER_ZIP_PROJECT_SKIP_DIR_NAMES,
  isFolderZipTooLargeError,
  packLocalFolderToZip,
} from '../awb/folderZip.js';
import { describeTooLarge } from '../awb/importLocalFolder.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { teamEventStream } from './teamEvents.js';
import {
  TEAM_METHODS,
  TeamHttpError,
  assertTeamPath,
  teamDownloadBlob,
  teamRequest,
  teamUploadBlob,
  type TeamMethod,
} from './teamHttp.js';

let registered = false;

/** 空文件夹也要传一个合法的 zip（只有 end-of-central-directory 记录）。 */
const EMPTY_ZIP = Buffer.concat([Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.alloc(18)]);

/** 把本机文件夹打成 zip 传成团队空间的 blob（项目资源「从本机文件夹上传」）。 */
export async function uploadFolderAsBlob(spaceId: string, folderPath: string): Promise<unknown> {
  if (!spaceId) throw new TeamHttpError('spaceId required', 'invalid_params', 400);
  const st = await fs.stat(folderPath).catch(() => null);
  if (!st?.isDirectory()) throw new TeamHttpError('folder not found', 'invalid_params', 400);
  let packed;
  try {
    packed = await packLocalFolderToZip(folderPath, { skipDirNames: FOLDER_ZIP_PROJECT_SKIP_DIR_NAMES });
  } catch (error) {
    if (isFolderZipTooLargeError(error)) throw new TeamHttpError(describeTooLarge(error, '上传'), 'fs_too_large', 413);
    throw error;
  }
  try {
    const data = packed.archivePath ? await fs.readFile(packed.archivePath) : EMPTY_ZIP;
    return await teamUploadBlob(spaceId, {
      filename: `${path.basename(folderPath) || 'folder'}.zip`,
      contentType: 'application/zip',
      data,
    });
  } finally {
    await cleanupPackedFolderArchive(packed.archivePath);
  }
}

/** IPC 错误带 code/status 回到渲染进程（Electron 只透传 message，这里编码进去）。 */
function rethrow(error: unknown): never {
  if (error instanceof TeamHttpError) {
    throw new Error(JSON.stringify({ team: true, message: error.message, code: error.code, status: error.status, data: error.data }));
  }
  throw error instanceof Error ? error : new Error(String(error));
}

export function registerTeamIpc(): void {
  if (registered) return;
  registered = true;

  ipcMain.handle('team:request', async (event, methodRaw: unknown, pathRaw: unknown, body: unknown) => {
    assertTrustedAppRendererEvent(event);
    const method = String(methodRaw).toUpperCase() as TeamMethod;
    try {
      if (!TEAM_METHODS.includes(method)) throw new TeamHttpError('invalid method', 'invalid_method', 400);
      return await teamRequest(method, assertTeamPath(pathRaw), body ?? undefined);
    } catch (error) {
      rethrow(error);
    }
  });

  ipcMain.handle('team:upload', async (event, spaceIdRaw: unknown, fileRaw: unknown) => {
    assertTrustedAppRendererEvent(event);
    try {
      const spaceId = typeof spaceIdRaw === 'string' ? spaceIdRaw : '';
      const file = (fileRaw ?? {}) as { filePath?: string; filename?: string; contentType?: string; base64?: string };
      if (!spaceId) throw new TeamHttpError('spaceId required', 'invalid_params', 400);
      if (typeof file.filePath === 'string' && file.filePath) {
        const data = await fs.readFile(file.filePath);
        return await teamUploadBlob(spaceId, {
          filename: file.filename || path.basename(file.filePath),
          contentType: file.contentType,
          data,
        });
      }
      if (typeof file.base64 !== 'string') throw new TeamHttpError('file required', 'invalid_params', 400);
      return await teamUploadBlob(spaceId, {
        filename: file.filename || 'file',
        contentType: file.contentType,
        data: Buffer.from(file.base64, 'base64'),
      });
    } catch (error) {
      rethrow(error);
    }
  });

  ipcMain.handle('team:uploadFolder', async (event, spaceIdRaw: unknown, folderRaw: unknown) => {
    assertTrustedAppRendererEvent(event);
    try {
      return await uploadFolderAsBlob(
        typeof spaceIdRaw === 'string' ? spaceIdRaw : '',
        typeof folderRaw === 'string' ? folderRaw : '',
      );
    } catch (error) {
      rethrow(error);
    }
  });

  ipcMain.handle('team:openBlob', async (event, blobIdRaw: unknown, filenameRaw: unknown) => {
    assertTrustedAppRendererEvent(event);
    try {
      const blobId = typeof blobIdRaw === 'string' ? blobIdRaw : '';
      const filename = path.basename(typeof filenameRaw === 'string' && filenameRaw ? filenameRaw : blobId);
      const data = await teamDownloadBlob(blobId);
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'beatrice-team-'));
      const target = path.join(dir, filename);
      await fs.writeFile(target, data);
      await shell.openPath(target);
      return { path: target };
    } catch (error) {
      rethrow(error);
    }
  });

  ipcMain.handle('team:events:start', (event) => {
    assertTrustedAppRendererEvent(event);
    teamEventStream.start();
    return true;
  });
}

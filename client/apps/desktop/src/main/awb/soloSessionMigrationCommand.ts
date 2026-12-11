import { app, dialog } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from '../logger.js';
import { blobUrl, openBlobFile, resolveHashRef, restoreBlob } from '../cindy-media/blobStore.js';
import { createBetterSqliteDatabase } from '../localDb/betterSqliteFactory.js';
import { closeDb, ensureReady, getDbPathForUser, getRawDb } from '../localDb/index.js';
import { awbDataOwnerId, readAwbSessionCredentials } from './store.js';
import { exportSoloSessions, importSoloSessions, MIGRATION_MEDIA_CHUNK_BYTES } from './soloSessionMigration.js';

const log = createLogger('solo-session-migration');
const extension = 'beatrice-migration';
const filters = [{ name: 'Beatrice 个人会话迁移包', extensions: [extension] }];

export async function runSoloSessionMigrationCommand(mode: string, suppliedFile?: string): Promise<number> {
  if (!app.requestSingleInstanceLock()) {
    await app.whenReady();
    dialog.showErrorBox('个人会话迁移', '请先完全退出 Beatrice，再打开迁移工具。');
    return 1;
  }

  await app.whenReady();
  try {
    const credentials = readAwbSessionCredentials();
    if (!credentials) {
      dialog.showErrorBox('个人会话迁移', '请先登录 Beatrice 并打开一次个人工作台，完全退出后再启动迁移工具。');
      return 1;
    }
    const owner = awbDataOwnerId(credentials);
    if (!fs.existsSync(getDbPathForUser(owner))) {
      dialog.showErrorBox('个人会话迁移', '没有找到当前账号的本机数据。请先打开一次个人工作台，完全退出 Beatrice 后重试。');
      return 1;
    }
    if (mode === '--export-solo-sessions') {
      const selected = await dialog.showSaveDialog({
        title: '导出个人会话',
        defaultPath: path.join(app.getPath('documents'), `Beatrice-${new Date().toISOString().slice(0, 10)}.${extension}`),
        filters,
      });
      if (selected.canceled || !selected.filePath) return 0;
      const destination = selected.filePath.toLowerCase().endsWith(`.${extension}`)
        ? selected.filePath : `${selected.filePath}.${extension}`;
      if (destination !== selected.filePath && fs.existsSync(destination)) {
        throw new Error('目标迁移包已存在。请另选文件名，或选中该文件并确认替换。');
      }
      const stagedDirectory = fs.mkdtempSync(path.join(path.dirname(destination), '.beatrice-migration-'));
      try {
        const stagedFile = path.join(stagedDirectory, `sessions.${extension}`);
        const source = createBetterSqliteDatabase(getDbPathForUser(owner), { readonly: true, fileMustExist: true });
        try {
          const bundle = createBetterSqliteDatabase(stagedFile);
          try {
            const result = await exportSoloSessions(source, bundle, owner, async blob => {
              const { mimeType } = resolveHashRef(blob.hash, blob.ext);
              if (mimeType !== blob.mime_type) throw new Error('旧电脑上的附件类型与记录不一致。');
              try {
                const opened = await openBlobFile(blobUrl(blob.hash, blob.ext));
                if (opened.totalSize !== blob.bytes) {
                  await opened.file.close();
                  throw new Error('旧电脑上的附件大小与记录不一致。');
                }
                return opened.file.createReadStream({ highWaterMark: MIGRATION_MEDIA_CHUNK_BYTES });
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
                throw error;
              }
            });
            bundle.close();
            fs.renameSync(stagedFile, destination);
            await dialog.showMessageBox({
              type: 'info',
              message: `已导出 ${result.sessions} 个个人会话`,
              detail: result.missingMedia
                ? `${result.missingMedia} 个附件的本机副本缺失，未纳入迁移包。请把迁移包复制到新电脑导入。`
                : '请把迁移包复制到新电脑导入。迁移包包含会话内容，请妥善保管。',
            });
          } finally {
            if (bundle.open) bundle.close();
          }
        } finally {
          source.close();
        }
      } finally {
        fs.rmSync(stagedDirectory, { recursive: true, force: true });
      }
      return 0;
    }

    const selected = suppliedFile ? [suppliedFile] : (await dialog.showOpenDialog({
      title: '导入个人会话',
      properties: ['openFile'],
      filters,
    })).filePaths;
    const file = selected[0];
    if (!file) return 0;
    if (!file.toLowerCase().endsWith(`.${extension}`)) {
      dialog.showErrorBox('导入个人会话', '请选择扩展名为 .beatrice-migration 的 Beatrice 迁移包。');
      return 1;
    }

    const bundle = createBetterSqliteDatabase(file, { readonly: true, fileMustExist: true });
    try {
      const ready = await ensureReady(owner);
      if (!ready.ready) return 1;
      const result = await importSoloSessions(bundle, getRawDb(), owner, async (blob, chunks) => {
        const expected = resolveHashRef(blob.hash, blob.ext);
        if (expected.mimeType !== blob.mime_type) throw new Error('迁移包中的附件类型不受支持。');
        await restoreBlob(blob.hash, blob.ext, blob.bytes, chunks);
      });
      await dialog.showMessageBox({
        type: 'info',
        message: `已导入 ${result.imported} 个个人会话`,
        detail: `已跳过 ${result.skipped} 个已存在的会话。请打开 Beatrice，在个人工作台查看历史。`,
      });
    } finally {
      bundle.close();
      closeDb();
    }
    return 0;
  } catch (error) {
    log.warn('session migration failed', error);
    const message = error instanceof Error && /[\u4e00-\u9fff]/u.test(error.message) &&
      !('code' in error) ? error.message : '请确认迁移包可读、保存位置有权限且磁盘空间充足，然后重试。';
    dialog.showErrorBox('个人会话迁移失败', message);
    return 1;
  }
}

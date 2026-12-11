import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { DatabaseSync, backup } from 'node:sqlite';
import type Database from 'better-sqlite3';
import {
  exportSoloSessions, importSoloSessions, readMigrationOwner, MIGRATION_MEDIA_CHUNK_BYTES,
} from '../../src/main/awb/soloSessionMigration.js';
import { blobUrl, openBlobFile, restoreBlob } from '../../src/main/cindy-media/blobStore.js';
import { setMediaProfile } from './electron-profile.js';

const extension = '.beatrice-migration';
const input = createInterface({ input: process.stdin, output: process.stdout });

function dbAdapter(db: DatabaseSync): Database.Database {
  return {
    prepare: db.prepare.bind(db),
    exec: db.exec.bind(db),
    get inTransaction() { return db.isTransaction; },
    pragma: (query: string) => query.includes('=') ? db.exec(`PRAGMA ${query}`) : db.prepare(`PRAGMA ${query}`).all(),
    transaction: (fn: () => unknown) => () => {
      db.exec('BEGIN');
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } finally {
        if (db.isTransaction) db.exec('ROLLBACK');
      }
    },
  } as unknown as Database.Database;
}

function checkDesktopClosed() {
  if (process.platform !== 'win32') return;
  const tasklist = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tasklist.exe');
  const processes = execFileSync(tasklist, ['/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
  if (/^"(?:Beatrice(?:Global|Dev)?|Cindy(?:Global|Dev)?)\.exe",/im.test(processes)) {
    throw new Error('Beatrice 还在运行。请从托盘图标的右键菜单选择「退出」，再重新运行工具。');
  }
}

type Profile = { directory: string; dbFile: string; owner: string; modified: Date };

async function profiles() {
  const appData = process.env.APPDATA;
  if (!appData) throw new Error('找不到 Windows 的 APPDATA，无法定位 Beatrice 数据。');
  const result: Profile[] = [];
  for (const name of ['Beatrice', 'BeatriceGlobal']) {
    const directory = path.join(appData, name);
    const entries = await fs.readdir(directory, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries) {
      const match = /^cindy-(awb-[a-f0-9]{64})\.db$/.exec(entry.name);
      if (!match || !entry.isFile()) continue;
      const dbFile = path.join(directory, entry.name);
      result.push({ directory, dbFile, owner: match[1], modified: (await fs.stat(dbFile)).mtime });
    }
  }
  return result.sort((a, b) => b.modified.getTime() - a.modified.getTime());
}

async function selectProfile(options: Profile[]) {
  if (!options.length) {
    throw new Error('没有找到匹配的个人会话数据库。请用原服务的同一账号登录 Beatrice，打开一次个人工作台并退出。');
  }
  if (options.length === 1) return options[0];
  console.log('找到多份本机数据，请选择要操作的数据库。无法判断时输入 0 退出。');
  for (const [index, option] of options.entries()) {
    console.log(`  ${index + 1}. ${path.basename(option.directory)} / ${option.owner.slice(-8)} / 最近写入 ${option.modified.toLocaleString('zh-CN')}`);
  }
  const value = Number(await input.question('输入编号后按回车：'));
  const selected = options[value - 1];
  if (!selected) throw new Error('未选择数据库。请重新运行工具。');
  return selected;
}

async function exportHistory(profile: Profile) {
  setMediaProfile(profile.directory);
  const name = `Beatrice-${profile.owner.slice(-8)}-${Date.now()}${extension}`;
  const destination = path.join(process.cwd(), name);
  const staging = await fs.mkdtemp(path.join(process.cwd(), '.migration-'));
  try {
    const file = path.join(staging, name);
    const source = new DatabaseSync(profile.dbFile, { readOnly: true });
    try {
      const bundle = new DatabaseSync(file);
      try {
        const result = await exportSoloSessions(dbAdapter(source), dbAdapter(bundle), profile.owner, async blob => {
          try {
            const media = await openBlobFile(blobUrl(blob.hash, blob.ext));
            return media.file.createReadStream({ highWaterMark: MIGRATION_MEDIA_CHUNK_BYTES });
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
            throw error;
          }
        });
        console.log(`已导出 ${result.sessions} 个个人会话。缺失的本机附件副本 ${result.missingMedia} 个。`);
      } finally {
        bundle.close();
      }
      await fs.rename(file, destination);
    } finally {
      source.close();
    }
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
  console.log(`迁移包已保存到：${destination}`);
}

async function importHistory(options: Profile[], suppliedFile?: string) {
  const localPackages = (await fs.readdir(process.cwd())).filter(name => name.endsWith(extension));
  const file = suppliedFile || (localPackages.length === 1 ? localPackages[0] :
    (await input.question('请粘贴 .beatrice-migration 文件路径，然后按回车：')).trim().replace(/^"|"$/g, ''));
  if (!file.toLowerCase().endsWith(extension)) throw new Error('请选择旧电脑导出的 .beatrice-migration 文件。');
  const bundle = new DatabaseSync(file, { readOnly: true });
  try {
    const profile = await selectProfile(options.filter(option => option.owner === readMigrationOwner(dbAdapter(bundle))));
    setMediaProfile(profile.directory);
    checkDesktopClosed();
    const target = new DatabaseSync(profile.dbFile);
    try {
      const snapshot = `${profile.dbFile}.before-migration-${Date.now()}`;
      await backup(target, snapshot);
      const result = await importSoloSessions(dbAdapter(bundle), dbAdapter(target), profile.owner, async (blob, chunks) => {
        await restoreBlob(blob.hash, blob.ext, blob.bytes, chunks);
      });
      console.log(`已导入 ${result.imported} 个个人会话，跳过 ${result.skipped} 个已有会话。`);
      console.log(`导入前的数据库备份：${snapshot}`);
      console.log('请打开 Beatrice → 个人工作台，查看已导入的会话。');
    } finally {
      target.close();
    }
  } finally {
    bundle.close();
  }
}

try {
  checkDesktopClosed();
  const options = await profiles();
  if (process.argv[2] === 'export') await exportHistory(await selectProfile(options));
  else if (process.argv[2] === 'import') await importHistory(options, process.argv[3]);
  else throw new Error('请从工具文件夹内运行「导出个人会话」或「导入个人会话」。');
} catch (error) {
  const detail = error instanceof Error && !('code' in error) && /[\u4e00-\u9fff]/u.test(error.message)
    ? error.message
    : '请确认选中了有效的迁移包、所在目录可读写、磁盘空间充足。';
  const code = error instanceof Error && 'code' in error ? `（${error.code}）` : '';
  console.error(`操作未完成${code}。${detail}\n请保留旧电脑数据和迁移包，关闭 Beatrice 后再试。`);
  process.exitCode = 1;
} finally {
  input.close();
}

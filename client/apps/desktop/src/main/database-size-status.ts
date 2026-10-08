import fs from 'node:fs';

export type DatabaseSizeStatus = { databaseBytes: number | null };

export interface DatabaseSizeStatusDeps {
  getCurrentDbPath: () => string | null;
  statSync?: (filePath: string) => { isFile(): boolean; size: number };
}

/** 当前账号本机 SQLite 数据库及其 -wal / -shm / -journal 旁路文件的总字节数。 */
export function collectDatabaseSizeStatus(deps: DatabaseSizeStatusDeps): DatabaseSizeStatus {
  const dbFilePath = deps.getCurrentDbPath();
  if (!dbFilePath) return { databaseBytes: null };

  const statSync = deps.statSync ?? ((filePath: string) => fs.statSync(filePath));
  let databaseBytes = 0;
  let found = false;
  for (const candidate of [
    dbFilePath,
    `${dbFilePath}-wal`,
    `${dbFilePath}-shm`,
    `${dbFilePath}-journal`,
  ]) {
    try {
      const stat = statSync(candidate);
      if (stat.isFile()) {
        databaseBytes += stat.size;
        found = true;
      }
    } catch {
      // SQLite 旁路文件可选，两次检查之间也可能消失。
    }
  }
  return { databaseBytes: found ? databaseBytes : null };
}

import { createRequire } from 'node:module';
import { parentPort, workerData } from 'node:worker_threads';
import type Database from 'better-sqlite3';
import { createLegacyConversationMigrationDb, type LegacyConversationMigrationDb } from './legacyConversationMigrationDb.js';

import { stageLegacyDatabaseSnapshot } from './legacyUpgradeSnapshot.js';

const port = parentPort;
if (!port) throw new Error('The conversation migration requires a worker thread');

const options = workerData as {
  source: string;
  target: string;
  copyUiState: boolean;
  modulePath?: string;
  nativeBinding?: string;
  stagingPath?: string;
};
const load = createRequire(import.meta.url);
const Sqlite = load(options.modulePath ?? 'better-sqlite3') as typeof Database;
const source = new Sqlite(options.source, { readonly: true, fileMustExist: true, nativeBinding: options.nativeBinding });
const target = new Sqlite(options.stagingPath ? ':memory:' : options.target, { fileMustExist: !options.stagingPath, nativeBinding: options.nativeBinding });
target.pragma('busy_timeout = 1000');
target.pragma('synchronous = NORMAL');

const migration = options.stagingPath ? null : createLegacyConversationMigrationDb(source, target, options.copyUiState);
port.on('message', async ({ id, name, args }) => {
  try {
    if (name === 'stageSnapshot' && options.stagingPath) {
      await stageLegacyDatabaseSnapshot(Sqlite, source, options.stagingPath, options.nativeBinding);
      port.postMessage({ id });
      return;
    }
    if (!migration) throw new Error('Migration database unavailable');
    const operation = migration[name as keyof LegacyConversationMigrationDb] as (...args: unknown[]) => unknown;
    port.postMessage({ id, result: await operation(...args) });
  } catch (error) {
    port.postMessage({ id, code: (error as NodeJS.ErrnoException)?.code ?? 'WORKER_RPC_ERROR', error: String(error) });
  }
});

import path from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  resolveBetterSqliteModuleEntry,
  resolveBetterSqliteNativeBinding,
} from '../localDb/betterSqliteFactory.js';
import type { LegacyConversationMigrationDb } from './legacyConversationMigrationDb.js';

export type MigrationClient = {
  [K in keyof LegacyConversationMigrationDb]: (
    ...args: Parameters<LegacyConversationMigrationDb[K]>
  ) => Promise<ReturnType<LegacyConversationMigrationDb[K]>>;
} & { close(): Promise<void>; stageSnapshot(): Promise<void> };

export function startLegacyConversationMigrationWorker(
  source: string, target: string, copyUiState: boolean, isCurrent: () => boolean, stagingPath?: string,
): MigrationClient {
  const worker = new Worker(path.join(__dirname, 'legacyConversationMigrationWorker.js'), {
    workerData: {
      source, target, copyUiState, stagingPath,
      modulePath: resolveBetterSqliteModuleEntry(),
      nativeBinding: resolveBetterSqliteNativeBinding(),
    },
  });
  let requestId = 0;
  let fatal: Error | undefined;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  const stop = (error: Error) => {
    fatal ??= error;
    for (const { reject } of pending.values()) reject(fatal);
    pending.clear();
  };
  worker.on('error', stop);
  worker.on('exit', code => stop(new Error(`Conversation migration worker exited (${code})`)));
  worker.on('message', ({ id, result, code, error }) => {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    if (error) request.reject(Object.assign(new Error(error), { code }));
    else request.resolve(result);
  });
  let closing: Promise<void> | undefined;
  const cancellation = setInterval(() => {
    if (!isCurrent()) void close();
  }, 100).unref();
  function close(): Promise<void> {
    clearInterval(cancellation);
    stop(new Error('Conversation migration worker closed'));
    closing ??= worker.terminate().then(() => undefined);
    return closing;
  }
  type Commands = LegacyConversationMigrationDb & { stageSnapshot(): void };
  function call<K extends keyof Commands>(
    name: K, ...args: Parameters<Commands[K]>
  ): Promise<ReturnType<Commands[K]>> {
    if (fatal || !isCurrent()) return Promise.reject(fatal ?? new Error('Conversation migration owner changed'));
    return new Promise((resolve, reject) => {
      const id = ++requestId;
      pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      try {
        worker.postMessage({ id, name, args });
      } catch (error) {
        pending.delete(id);
        reject(error);
      }
    });
  }
  return {
    stageSnapshot: () => call('stageSnapshot'),
    adopted: () => call('adopted'),
    configureExclusive: () => call('configureExclusive'),
    copyOwnerFiles: (...args) => call('copyOwnerFiles', ...args),
    mergeExclusive: () => call('mergeExclusive'),
    suspendAdoptedRuntime: () => call('suspendAdoptedRuntime'),
    hasRuntimeData: () => call('hasRuntimeData'),
    configureRuntimeState: (...args) => call('configureRuntimeState', ...args),
    needsMigration: () => call('needsMigration'),
    prepare: () => call('prepare'),
    list: () => call('list'),
    apply: (...args) => call('apply', ...args),
    complete: () => call('complete'),
    close,
  };
}

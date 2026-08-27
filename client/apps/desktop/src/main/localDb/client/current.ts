import type { DbClient } from './DbClient.js';

export type CurrentDbClientSnapshot = {
  client: DbClient;
  userId: string;
  clientEpoch: number;
};

let clientEpoch = 0;
let current: CurrentDbClientSnapshot | null = null;

export function setCurrentDbClient(client: DbClient, userId: string): void {
  clientEpoch += 1;
  current = { client, userId, clientEpoch };
}

export function clearCurrentDbClient(client?: DbClient): void {
  if (client && current?.client !== client) return;
  if (current === null) return;
  clientEpoch += 1;
  current = null;
}

export function getDbClient(): DbClient {
  if (!current) {
    throw new Error('DbClient not ready');
  }
  return current.client;
}

export function tryGetDbClient(): DbClient | null {
  return current?.client ?? null;
}

export function getCurrentDbClientUserId(): string | null {
  return current?.userId ?? null;
}

/** 同一引用上读出 client、userId 与 clientEpoch，避免分两次读赶上账号切换。 */
export function getCurrentDbClientSnapshot(): CurrentDbClientSnapshot | null {
  return current;
}

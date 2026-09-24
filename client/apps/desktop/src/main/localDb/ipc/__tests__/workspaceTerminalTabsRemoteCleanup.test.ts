/**
 * deleteRemoteWorkspaceTerminalTabs —— 换 AWB 账号时清掉本地终端页签表里
 * Server 侧(awb:// / ssh://)的行。
 *
 * 只测这一个函数,不测 registerWorkspaceTerminalTabsIpc 的其它 handler
 * (已有别的用例覆盖 CRUD)。
 */
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { beforeEach, afterAll, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  db: null as ReturnType<typeof drizzle> | null,
  sqlite: null as InstanceType<typeof import('better-sqlite3')> | null,
}));

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('../../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../client/current', () => ({
  getDbClient: () => ({ drizzle: h.db }),
}));

import { deleteRemoteWorkspaceTerminalTabs } from '../workspaceTerminalTabs.js';

function createDb(): void {
  h.sqlite?.close();
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE workspace_terminal_tabs (
      id TEXT PRIMARY KEY NOT NULL,
      workspace_key TEXT NOT NULL,
      position INTEGER NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  h.sqlite = sqlite;
  h.db = drizzle(sqlite);
}

function seed(id: string, workspaceKey: string): void {
  h.sqlite!
    .prepare(
      'INSERT INTO workspace_terminal_tabs (id, workspace_key, position, is_active, state, created_at, updated_at) VALUES (?, ?, 0, 0, \'{}\', 0, 0)',
    )
    .run(id, workspaceKey);
}

function remainingIds(): string[] {
  return (h.sqlite!.prepare('SELECT id FROM workspace_terminal_tabs ORDER BY id').all() as Array<{
    id: string;
  }>).map((r) => r.id);
}

afterAll(() => {
  h.sqlite?.close();
});

describe('deleteRemoteWorkspaceTerminalTabs', () => {
  beforeEach(() => {
    createDb();
  });

  it('删掉 awb:// 与 ssh:// 开头的行,本机终端(裸路径)行保留', async () => {
    seed('t-awb', 'awb://default');
    seed('t-ssh', 'ssh://box/srv/app');
    seed('t-local', '/home/dev/project');

    await deleteRemoteWorkspaceTerminalTabs();

    expect(remainingIds()).toEqual(['t-local']);
  });

  it('没有 Server 侧行时是 no-op,不报错', async () => {
    seed('t-local', '/home/dev/project');
    await expect(deleteRemoteWorkspaceTerminalTabs()).resolves.toBeUndefined();
    expect(remainingIds()).toEqual(['t-local']);
  });
});

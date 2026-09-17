import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

// Migration companion scripts intentionally use CommonJS so the runtime loader can
// replay them (see migrationScriptModuleFormat.test.ts).
const migration0100 =
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../../../../drizzle/scripts/0100_absent_luke_cage.ts') as {
    run(db: Database.Database): void;
  };

/**
 * 0100 把终端页签从「按会话」搬到「按工作区」。这是本次改造里唯一会动存量数据的
 * 一步，所以逐条钉住它的四个判定：并入同工作区、重编号、active 只留一个、
 * 归不到工作区的行退场，以及非 terminal 行不被碰。
 */
function setupDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY NOT NULL, working_dir TEXT);
    CREATE TABLE right_sidebar_tabs (
      id TEXT PRIMARY KEY NOT NULL,
      session_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      position INTEGER NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE workspace_terminal_tabs (
      id TEXT PRIMARY KEY NOT NULL,
      workspace_key TEXT NOT NULL,
      position INTEGER NOT NULL,
      is_active INTEGER NOT NULL DEFAULT false,
      state TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX workspace_terminal_tabs_workspace_idx
      ON workspace_terminal_tabs (workspace_key, position);
  `);
  return db;
}

function addSession(db: Database.Database, id: string, workingDir: string | null): void {
  db.prepare('INSERT INTO sessions (id, working_dir) VALUES (?, ?)').run(id, workingDir);
}

function addTab(
  db: Database.Database,
  id: string,
  sessionId: string,
  kind: string,
  isActive = 0,
): void {
  db.prepare(
    `INSERT INTO right_sidebar_tabs
       (id, session_id, kind, position, is_active, state, created_at, updated_at)
     VALUES (?, ?, ?, 0, ?, ?, 1, 1)`,
  ).run(id, sessionId, kind, isActive, JSON.stringify({ title: id }));
}

function movedTabs(db: Database.Database) {
  return db
    .prepare(
      'SELECT id, workspace_key, position, is_active, state FROM workspace_terminal_tabs ORDER BY workspace_key, position',
    )
    .all() as Array<{
    id: string;
    workspace_key: string;
    position: number;
    is_active: number;
    state: string;
  }>;
}

describe('0100 workspace terminal migration', () => {
  it('merges terminals from different chats on the same workspace into one group', () => {
    const db = setupDb();
    // 两个对话、同一个工作区（其中一个是 worktree 子树）—— 合并前它们互相看不见。
    addSession(db, 's1', 'awb://default');
    addSession(db, 's2', 'awb://default/.cindy-worktrees/fix-login');
    addTab(db, 't1', 's1', 'terminal', 1);
    addTab(db, 't2', 's2', 'terminal', 1);

    migration0100.run(db);

    const rows = movedTabs(db);
    expect(rows.map((r) => r.workspace_key)).toEqual(['awb://default', 'awb://default']);
    // 重编号：都从 0 起算，合并后不能两行都叫 position 0。
    expect(rows.map((r) => r.position)).toEqual([0, 1]);
    // active 只能留一个，否则面板会同时高亮两条。
    expect(rows.filter((r) => r.is_active === 1)).toHaveLength(1);
    expect(rows.every((r) => JSON.parse(r.state).title)).toBe(true);
  });

  it('keeps an SSH project as its own group and normalizes the trailing slash', () => {
    const db = setupDb();
    addSession(db, 's1', 'ssh://web-1/srv/app');
    addSession(db, 's2', 'ssh://web-1/srv/app/');
    addSession(db, 's3', 'ssh://web-1/srv/other');
    addTab(db, 't1', 's1', 'terminal');
    addTab(db, 't2', 's2', 'terminal');
    addTab(db, 't3', 's3', 'terminal');

    migration0100.run(db);

    const rows = movedTabs(db);
    // 同一项目的两种写法归一组；同一机器上的另一个项目自成一组。
    expect(rows.filter((r) => r.workspace_key === 'ssh://web-1/srv/app')).toHaveLength(2);
    expect(rows.filter((r) => r.workspace_key === 'ssh://web-1/srv/other')).toHaveLength(1);
  });

  it('drops terminals whose session cannot be resolved to a workspace', () => {
    const db = setupDb();
    addSession(db, 's1', '/Users/alice/local'); // 本机路径：产品模式下不构成工作区
    addSession(db, 's2', null);
    addSession(db, 's3', '   ');
    addTab(db, 't1', 's1', 'terminal');
    addTab(db, 't2', 's2', 'terminal');
    addTab(db, 't3', 's3', 'terminal');
    // 会话已被删掉的孤儿行（LEFT JOIN 拿不到 working_dir）。
    addTab(db, 't4', 'missing-session', 'terminal');

    migration0100.run(db);

    expect(movedTabs(db)).toHaveLength(0);
    expect(db.prepare('SELECT COUNT(*) AS n FROM right_sidebar_tabs WHERE kind = ?').get('terminal')).toEqual(
      { n: 0 },
    );
  });

  it('leaves non-terminal tabs untouched', () => {
    const db = setupDb();
    addSession(db, 's1', 'awb://default');
    addTab(db, 't1', 's1', 'terminal');
    addTab(db, 'f1', 's1', 'file-browser');
    addTab(db, 'r1', 's1', 'review');

    migration0100.run(db);

    const left = db.prepare('SELECT id, kind FROM right_sidebar_tabs ORDER BY id').all();
    expect(left).toEqual([
      { id: 'f1', kind: 'file-browser' },
      { id: 'r1', kind: 'review' },
    ]);
    expect(movedTabs(db).map((r) => r.id)).toEqual(['t1']);
  });

  it('is a no-op on a database with no terminal tabs', () => {
    const db = setupDb();
    addSession(db, 's1', 'awb://default');
    addTab(db, 'f1', 's1', 'file-browser');

    expect(() => migration0100.run(db)).not.toThrow();
    expect(movedTabs(db)).toHaveLength(0);
  });
});

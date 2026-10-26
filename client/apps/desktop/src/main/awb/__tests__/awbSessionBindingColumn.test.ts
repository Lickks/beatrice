/**
 * 桌面重启后同一会话不再新建 Server 会话:绑定单独存在 sessions.awb_session_id(迁移 0112)。
 *
 * 以前绑定只存在 sdk_session_id 的 `awb:<sess>` 标记里,那一列还要存引擎会话号,被覆盖后
 * 桌面一重启进程内 sessionMap 清空,ensureAwbServerSession 读不到绑定就 session_create,
 * 同一个会话的用量被拆到两条 Server 会话上。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => vi.fn());
const dbUpdateSet = vi.hoisted(() => vi.fn());
const dbSelectRows = vi.hoisted(() => ({ current: [] as Array<Record<string, unknown>> }));

vi.mock('../controlPlane.js', () => ({
  createAwbNodeClient: () => ({ rpc }),
}));
vi.mock('../store.js', () => ({
  readAwbSessionCredentials: () => ({ token: 't', baseUrl: 'http://node' }),
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => ({
    drizzle: {
      select: () => ({
        from: () => ({
          where: () => ({ limit: async () => dbSelectRows.current }),
        }),
      }),
      update: () => ({
        set: (patch: Record<string, unknown>) => {
          dbUpdateSet(patch);
          return { where: async () => {} };
        },
      }),
    },
  }),
}));
vi.mock('../../localDb/schema.js', () => ({ sessions: {} }));
vi.mock('drizzle-orm', () => ({ eq: () => ({}) }));
vi.mock('../../localDb/ipc/sessions.js', () => ({ broadcastSessionPatched: vi.fn() }));

const { ensureAwbServerSession, readAwbSessionIdBinding } = await import('../chatTransport.js');

describe('sessions.awb_session_id 绑定列', () => {
  beforeEach(() => {
    rpc.mockReset();
    dbUpdateSet.mockReset();
    dbSelectRows.current = [];
  });

  it('建绑定时写进新列', async () => {
    rpc.mockResolvedValueOnce({ id: 'sess_new' });
    await ensureAwbServerSession('d-write', 'awb://demo', 'claude');
    expect(dbUpdateSet.mock.calls[0][0]).toMatchObject({ awbSessionId: 'sess_new' });
  });

  it('sdk_session_id 已被 Claude 会话号覆盖、进程刚重启时,复用新列里的 Server 会话', async () => {
    dbSelectRows.current = [
      {
        sdkSessionId: '901ee16d-9f69-4b89-a38d-cb401f243d43',
        awbSessionId: 'sess_original',
        workingDir: 'awb://demo',
        remoteHostId: 'awb',
      },
    ];
    expect(await readAwbSessionIdBinding('d-restart')).toBe('sess_original');

    rpc.mockResolvedValueOnce({ id: 'sess_original', workspace_name: 'demo' });
    const got = await ensureAwbServerSession('d-restart', 'awb://demo', 'claude');
    expect(got).toBe('sess_original');
    expect(rpc.mock.calls.map((c) => c[0])).toEqual(['session_get']);
  });

  it('升级前只有旧标记的行照旧认', async () => {
    dbSelectRows.current = [{ sdkSessionId: 'awb:sess_legacy', awbSessionId: null, workingDir: 'awb://demo' }];
    expect(await readAwbSessionIdBinding('d-legacy')).toBe('sess_legacy');
  });
});

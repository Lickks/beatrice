/**
 * `awb:login` / `awb:logout` 的换号清场行为。
 *
 * 这两个 handler 直接内联在 registerAwbIpc 里,没有拆成独立可测函数 —— 走
 * ipcMain.handle 捕获模式(同 right-sidebar-window/__tests__/ipc.test.ts),
 * 把 ipc.ts 依赖的每个模块都换成受控 stub,只对本次新增的三处收口断言:
 *   1. 登出总是关远端终端 + 作废模型目录快照;
 *   2. 登录只在身份(controlPlaneUrl + operator)真的变了才关远端终端,
 *      旧凭证为空(首次登录)不关 —— 登出那一步已经关过;
 *   3. 本地终端页签归属标记:null 不删、不同身份删 awb/ssh 行、相同身份不动。
 *
 * vi.mock 工厂会被整体 hoist 到文件最顶端,工厂体内不能引用后面才声明的
 * 顶层变量(会撞 TDZ)——所有受控状态与 spy 必须先经 vi.hoisted() 声明。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const H = vi.hoisted(() => {
  class FakeAwbHttpError extends Error {
    code?: string;
  }
  class FakeInvalidAwbControlPlaneUrlError extends Error {}
  const ipcMainHandlers = new Map<string, (e: unknown, ...args: unknown[]) => unknown>();
  return {
    FakeAwbHttpError,
    FakeInvalidAwbControlPlaneUrlError,
    ipcMainHandlers,
    // 持久化状态的受控替身;每个用例自己摆当前值。
    credentialsChanged: null as (() => void) | null,
    snapshots: [] as unknown[],
    storedPrevious: null as {
      operator: string;
      controlPlaneUrl?: string;
      nodeAccessToken?: string;
      nodeId?: string;
    } | null,
    sessionMode: 'local' as 'local' | 'signed-out',
    invalidateSession: vi.fn<(reason: string) => Promise<void>>(async () => {}),
    storedLastControlPlaneUrl: null as string | null,
    storedTerminalTabsOwner: null as string | null,
    loginAwb: vi.fn(),
    personalUsage: vi.fn(),
    nodeUsage: vi.fn(),
    nodeRpc: vi.fn(),
    logoutAwbSession: vi.fn(async (_credentials?: unknown) => {}),
    bumpAwbCredentialsGeneration: vi.fn(),
    saveAwbSessionCredentials: vi.fn(),
    clearAwbSessionCredentials: vi.fn(),
    setAwbTerminalTabsOwner: vi.fn(),
    recordAwbModelCatalog: vi.fn(),
    resetAwbModelCatalogSnapshot: vi.fn(),
    clearAwbScanResultCache: vi.fn(),
    disposeRemoteTerminalSessions: vi.fn(),
    deleteRemoteWorkspaceTerminalTabs: vi.fn(async () => {}),
    clearAwbSessionMap: vi.fn(async () => {}),
    awbWatchStopAll: vi.fn(),
    clearAwbOperatorIdentity: vi.fn(),
  };
});

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (_channel: string, snapshot: unknown) => H.snapshots.push(snapshot) } }] },
  dialog: {},
  ipcMain: {
    handle: vi.fn((channel: string, fn: (e: unknown, ...args: unknown[]) => unknown) => {
      H.ipcMainHandlers.set(channel, fn);
    }),
    __handlers: H.ipcMainHandlers,
  },
}));

vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: vi.fn(),
}));

vi.mock('../httpClient.js', () => ({
  AwbHttpClient: class {},
  AwbHttpError: H.FakeAwbHttpError,
}));

vi.mock('../controlPlane.js', () => ({
  createAwbNodeClient: vi.fn(() => ({ rpc: H.nodeRpc })),
  getPersonalUsageHistory: (days: number) => H.personalUsage(days),
  getNodeUsage: (params: Record<string, unknown>) => H.nodeUsage(params),
  loginAwb: (...args: unknown[]) => H.loginAwb(...args),
  logoutAwbSession: (credentials: unknown) => H.logoutAwbSession(credentials),
}));

vi.mock('../controlPlaneUrl.js', () => ({
  InvalidAwbControlPlaneUrlError: H.FakeInvalidAwbControlPlaneUrlError,
  normalizeAwbControlPlaneUrl: (raw: unknown) => {
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new H.FakeInvalidAwbControlPlaneUrlError('invalid url');
    }
    return raw.trim().replace(/\/+$/, '');
  },
}));

vi.mock('../sessionBridge.js', () => ({ awbEnsureWorkspace: vi.fn() }));

vi.mock('../store.js', () => ({
  bumpAwbCredentialsGeneration: () => H.bumpAwbCredentialsGeneration(),
  clearAwbSessionCredentials: (...args: unknown[]) =>
    H.clearAwbSessionCredentials(...args) ?? {
      configured: false,
      operator: null,
      controlPlaneUrl: H.storedLastControlPlaneUrl ?? '',
    },
  onAwbSessionCredentialsChanged: (cb: () => void) => { H.credentialsChanged = cb; return () => {}; },
  markAwbError: vi.fn(),
  markAwbOk: vi.fn(),
  readAwbSessionCredentials: () => H.storedPrevious,
  readAwbPublic: () => ({ configured: !!H.storedPrevious, operator: H.storedPrevious?.operator ?? null, nodeId: H.storedPrevious?.nodeId ?? null }),
  readAwbState: () => ({ lastControlPlaneUrl: H.storedLastControlPlaneUrl }),
  readAwbTerminalTabsOwner: () => H.storedTerminalTabsOwner,
  resolveAwbControlPlaneUrl: (
    credentials: { controlPlaneUrl?: string } | null | undefined,
    last: string | null,
  ) => credentials?.controlPlaneUrl ?? last ?? 'http://baked.example.test',
  saveAwbSessionCredentials: (c: { operator: string; controlPlaneUrl?: string }) => {
    H.saveAwbSessionCredentials(c);
    // 落到受控替身里,好让「DbClient 就绪后补跑清理」这类跨调用读 readAwbSessionCredentials()
    // 的逻辑,在测试里看到的是登录之后真实生效的身份,不是登录之前那个 stale 值。
    H.storedPrevious = { operator: c.operator, controlPlaneUrl: c.controlPlaneUrl };
    return { configured: true, operator: c.operator, controlPlaneUrl: c.controlPlaneUrl ?? '' };
  },
  setAwbTerminalTabsOwner: (owner: string | null) => {
    H.storedTerminalTabsOwner = owner;
    H.setAwbTerminalTabsOwner(owner);
  },
}));

vi.mock('../importLocalFolder.js', () => ({ importLocalFolderAsWorkspace: vi.fn() }));

vi.mock('../modelCatalogSnapshot.js', () => ({
  recordAwbModelCatalog: (...args: unknown[]) => H.recordAwbModelCatalog(...args),
  resetAwbModelCatalogSnapshot: () => H.resetAwbModelCatalogSnapshot(),
}));

vi.mock('../applyModelChoiceReconcile.js', () => ({ applyModelChoiceReconcile: vi.fn(async () => {}) }));
vi.mock('../../skillhub/zipDirectory.js', () => ({
  findPluginPackageRoot: vi.fn(),
  zipDirectoryContents: vi.fn(),
}));
vi.mock('../../skillhub/validatePluginPackage.js', () => ({
  validatePluginDirectory: vi.fn(),
  validatePluginZip: vi.fn(),
}));

vi.mock('../fsBridge.js', () => ({
  awbInstallPluginPackage: vi.fn(),
  awbListPlugins: vi.fn(),
  awbSetPluginEnabled: vi.fn(),
  awbUninstallPlugin: vi.fn(),
  clearAwbScanResultCache: () => H.clearAwbScanResultCache(),
}));

vi.mock('../../maker-ipc/terminal-handlers.js', () => ({
  disposeRemoteTerminalSessions: () => H.disposeRemoteTerminalSessions(),
}));

vi.mock('../../localDb/ipc/workspaceTerminalTabs.js', () => ({
  deleteRemoteWorkspaceTerminalTabs: () => H.deleteRemoteWorkspaceTerminalTabs(),
}));

vi.mock('../chatTransport.js', () => ({ clearAwbSessionMap: () => H.clearAwbSessionMap() }));

vi.mock('../../file-browser/awb-watch.js', () => ({
  awbWebSocketWatchRegistry: { stopAll: () => H.awbWatchStopAll() },
}));

vi.mock('../../authManager.js', () => ({
  clearAwbOperatorIdentity: () => H.clearAwbOperatorIdentity(),
  invalidateSession: (reason: string) => H.invalidateSession(reason),
}));

vi.mock('../../appSessionState.js', () => ({
  getActiveAppSession: () => ({ mode: H.sessionMode }),
}));

import { ipcMain } from 'electron';
import {
  expireAwbSession,
  registerAwbIpc,
  runPendingAwbGhostTerminalTabsCleanup,
} from '../ipc.js';

function getHandler(channel: string) {
  const handlers = (ipcMain as unknown as { __handlers: Map<string, (...a: unknown[]) => unknown> })
    .__handlers;
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`handler not registered: ${channel}`);
  return handler as (event: unknown, ...args: unknown[]) => Promise<unknown>;
}

// registerAwbIpc() 内部有「只注册一次」的模块级 guard(重复调用会被 ipcMain 拒绝),
// 所以只在这里调一次,把 handler 常驻在 ipcMainHandlers 里;每个用例只重置
// 受控状态变量和调用计数(vi.clearAllMocks 只清 mock.calls,不动 vi.fn(impl) 的
// 初始实现)。
registerAwbIpc();

beforeEach(() => {
  vi.clearAllMocks();
  H.storedPrevious = null;
  H.storedLastControlPlaneUrl = null;
  H.storedTerminalTabsOwner = null;
  H.sessionMode = 'local';
  H.snapshots.length = 0;
});

describe('迁移换票的节点身份通知', () => {
  it('自动换票保存了新节点后立即广播，额度不等轮询才发现迁移', () => {
    H.storedPrevious = { operator: 'marcus', nodeId: 'codex-node' };
    H.credentialsChanged!();
    expect(H.snapshots).toEqual([{ configured: true, operator: 'marcus', nodeId: 'codex-node' }]);
  });
});

describe('expireAwbSession（登录态被 Server 作废的统一入口）', () => {
  it('在用中：清本地登录态并记原因，经 invalidateSession 回登录页', async () => {
    H.storedPrevious = { operator: 'alice', nodeAccessToken: 'dead' };
    await expireAwbSession('account-unavailable', 'dead');
    expect(H.invalidateSession).toHaveBeenCalledWith('account-unavailable');
    expect(H.clearAwbSessionCredentials).toHaveBeenCalledWith('account-unavailable');
    expect(H.disposeRemoteTerminalSessions).toHaveBeenCalledTimes(1);
    expect(H.awbWatchStopAll).toHaveBeenCalledTimes(1);
  });

  it('本地票已换成别的（期间重新登录过）→ 什么都不动', async () => {
    H.storedPrevious = { operator: 'alice', nodeAccessToken: 'new-login' };
    await expireAwbSession('session-revoked', 'dead');
    expect(H.invalidateSession).not.toHaveBeenCalled();
    expect(H.clearAwbSessionCredentials).not.toHaveBeenCalled();
  });

  it('已在登录页（signed-out）→ 只清凭证记原因，不再弹会话过期', async () => {
    H.sessionMode = 'signed-out';
    H.storedPrevious = { operator: 'alice', nodeAccessToken: 'dead' };
    await expireAwbSession('session-revoked', 'dead');
    expect(H.invalidateSession).not.toHaveBeenCalled();
    expect(H.clearAwbSessionCredentials).toHaveBeenCalledWith('session-revoked');
  });
});

describe('awb:logout 用户自己登出', () => {
  it('先清本地再通知服务端，且不记被作废原因', async () => {
    H.storedPrevious = { operator: 'alice', nodeAccessToken: 'tok' };
    await getHandler('awb:logout')({});
    expect(H.clearAwbSessionCredentials).toHaveBeenCalledWith(null);
    expect(H.logoutAwbSession).toHaveBeenCalledWith(H.storedPrevious);
    expect(H.clearAwbSessionCredentials.mock.invocationCallOrder[0]).toBeLessThan(
      H.logoutAwbSession.mock.invocationCallOrder[0],
    );
  });
});

const NEW_CREDENTIALS_BASE = {
  user: 'u1',
  displayName: 'display',
  nodeId: 'node-1',
  nodeUrl: 'http://node.example',
  nodeAccessToken: 'tok',
  nodeExpiresAt: Date.now() + 900_000,
};

describe('awb:logout', () => {
  it('总是关远端终端 + 作废模型目录快照', async () => {
    H.storedPrevious = { operator: 'alice', controlPlaneUrl: 'http://cp.example' };
    const handler = getHandler('awb:logout');
    await handler({});
    expect(H.disposeRemoteTerminalSessions).toHaveBeenCalledTimes(1);
    expect(H.resetAwbModelCatalogSnapshot).toHaveBeenCalledTimes(1);
  });

  it('未登录时登出也照样关一次(幂等,不因为没有 previous 就跳过)', async () => {
    H.storedPrevious = null;
    const handler = getHandler('awb:logout');
    await handler({});
    expect(H.disposeRemoteTerminalSessions).toHaveBeenCalledTimes(1);
  });
});

describe('awb:login 换身份 vs 同身份', () => {
  it('旧账号存在且身份(operator)变了 → 关远端终端', async () => {
    H.storedPrevious = { operator: 'alice', controlPlaneUrl: 'http://cp.example' };
    H.loginAwb.mockResolvedValue({
      ...NEW_CREDENTIALS_BASE,
      operator: 'bob',
      controlPlaneUrl: 'http://cp.example',
    });
    const handler = getHandler('awb:login');
    await handler({}, 'bob', 'pw', 'http://cp.example');
    expect(H.disposeRemoteTerminalSessions).toHaveBeenCalledTimes(1);
  });

  it('旧账号存在且身份(controlPlaneUrl)变了 → 关远端终端', async () => {
    H.storedPrevious = { operator: 'alice', controlPlaneUrl: 'http://cp-old.example' };
    H.loginAwb.mockResolvedValue({
      ...NEW_CREDENTIALS_BASE,
      operator: 'alice',
      controlPlaneUrl: 'http://cp-new.example',
    });
    const handler = getHandler('awb:login');
    await handler({}, 'alice', 'pw', 'http://cp-new.example');
    expect(H.disposeRemoteTerminalSessions).toHaveBeenCalledTimes(1);
  });

  it('掉线用新密码重登同一账号同一地址 → 不关远端终端', async () => {
    H.storedPrevious = { operator: 'alice', controlPlaneUrl: 'http://cp.example' };
    H.loginAwb.mockResolvedValue({
      ...NEW_CREDENTIALS_BASE,
      operator: 'alice',
      controlPlaneUrl: 'http://cp.example',
    });
    const handler = getHandler('awb:login');
    await handler({}, 'alice', 'new-pw', 'http://cp.example');
    expect(H.disposeRemoteTerminalSessions).not.toHaveBeenCalled();
  });

  it('旧凭证为空(首次登录 / 登出后干净登录) → 不关(登出那一步已经关过)', async () => {
    H.storedPrevious = null;
    H.loginAwb.mockResolvedValue({
      ...NEW_CREDENTIALS_BASE,
      operator: 'alice',
      controlPlaneUrl: 'http://cp.example',
    });
    const handler = getHandler('awb:login');
    await handler({}, 'alice', 'pw', 'http://cp.example');
    expect(H.disposeRemoteTerminalSessions).not.toHaveBeenCalled();
  });

  it('登录成功总是作废模型目录快照,不看身份是否变化', async () => {
    H.storedPrevious = { operator: 'alice', controlPlaneUrl: 'http://cp.example' };
    H.loginAwb.mockResolvedValue({
      ...NEW_CREDENTIALS_BASE,
      operator: 'alice',
      controlPlaneUrl: 'http://cp.example',
    });
    const handler = getHandler('awb:login');
    await handler({}, 'alice', 'pw', 'http://cp.example');
    expect(H.resetAwbModelCatalogSnapshot).toHaveBeenCalledTimes(1);
  });
});

describe('awb:login 终端页签归属标记', () => {
  it('标记为 null(老用户升级)→ 直接记成当前身份,不删任何行', async () => {
    H.storedPrevious = null;
    H.storedTerminalTabsOwner = null;
    H.loginAwb.mockResolvedValue({
      ...NEW_CREDENTIALS_BASE,
      operator: 'alice',
      controlPlaneUrl: 'http://cp.example',
    });
    const handler = getHandler('awb:login');
    await handler({}, 'alice', 'pw', 'http://cp.example');
    expect(H.deleteRemoteWorkspaceTerminalTabs).not.toHaveBeenCalled();
    expect(H.setAwbTerminalTabsOwner).toHaveBeenCalledWith('http://cp.example|alice');
  });

  it('标记 ≠ 新身份 → 删 awb:// / ssh:// 行,再更新标记', async () => {
    H.storedPrevious = { operator: 'alice', controlPlaneUrl: 'http://cp.example' };
    H.storedTerminalTabsOwner = 'http://cp.example|alice';
    H.loginAwb.mockResolvedValue({
      ...NEW_CREDENTIALS_BASE,
      operator: 'bob',
      controlPlaneUrl: 'http://cp.example',
    });
    const handler = getHandler('awb:login');
    await handler({}, 'bob', 'pw', 'http://cp.example');
    expect(H.deleteRemoteWorkspaceTerminalTabs).toHaveBeenCalledTimes(1);
    expect(H.setAwbTerminalTabsOwner).toHaveBeenCalledWith('http://cp.example|bob');
  });

  it('标记 = 新身份 → 不删、不改标记', async () => {
    H.storedPrevious = { operator: 'alice', controlPlaneUrl: 'http://cp.example' };
    H.storedTerminalTabsOwner = 'http://cp.example|alice';
    H.loginAwb.mockResolvedValue({
      ...NEW_CREDENTIALS_BASE,
      operator: 'alice',
      controlPlaneUrl: 'http://cp.example',
    });
    const handler = getHandler('awb:login');
    await handler({}, 'alice', 'new-pw', 'http://cp.example');
    expect(H.deleteRemoteWorkspaceTerminalTabs).not.toHaveBeenCalled();
    expect(H.setAwbTerminalTabsOwner).not.toHaveBeenCalled();
  });
});

describe('awb:login 换身份时本地 DbClient 尚未就绪(退出本地模式→重新登录边界)——清理延后补跑', () => {
  // 复现:「退出登录」经 auth:exit-local 先 teardown 本地 DbClient,重新登录一个
  // 全新 / 不同的 operator 时,这段幽灵页签清理会在 DbClient 重建完成前(auth:enter-local
  // 还没跑到)抢先执行,撞上 getDbClient() 抛出的 "DbClient not ready"。删除只是清理,
  // 不该拖垮整次登录,但也不能一遇到就永久跳过 —— 「退出登录→登录另一个账号」是主路径,
  // 每次都会落在这个窗口里,直接跳过等于这条路径上的清理永远失效。正确做法是把这次
  // 清理延后到 DbClient 真正就绪之后,由 runPendingAwbGhostTerminalTabsCleanup 补跑。
  async function loginBobWhileDbClientNotReady() {
    H.storedPrevious = { operator: 'alice', controlPlaneUrl: 'http://cp.example' };
    H.storedTerminalTabsOwner = 'http://cp.example|alice';
    H.loginAwb.mockResolvedValue({
      ...NEW_CREDENTIALS_BASE,
      operator: 'bob',
      controlPlaneUrl: 'http://cp.example',
    });
    H.deleteRemoteWorkspaceTerminalTabs.mockRejectedValueOnce(new Error('DbClient not ready'));
    const handler = getHandler('awb:login');
    return handler({}, 'bob', 'pw', 'http://cp.example');
  }

  it('1. 未就绪时登录:登录成功,此时不删、不写回标记', async () => {
    const result = await loginBobWhileDbClientNotReady();
    expect(result).toMatchObject({ operator: 'bob' });
    // 尝试过一次(撞上 DbClient not ready),但没有删成功。
    expect(H.deleteRemoteWorkspaceTerminalTabs).toHaveBeenCalledTimes(1);
    // owner 标记不写回:身份仍算"未清理",留给 DbClient 就绪后补跑,不会漏删。
    expect(H.setAwbTerminalTabsOwner).not.toHaveBeenCalled();
  });

  it('2. 之后新账号的 DbClient 就绪:幽灵页签被删掉,owner 标记写回新身份', async () => {
    await loginBobWhileDbClientNotReady();
    // 模拟 registerLocalDbIpc 的 onReady 钩子在 DbClient 就绪后调用补跑;
    // 这次 deleteRemoteWorkspaceTerminalTabs 没有预设失败,走默认实现(成功)。
    await runPendingAwbGhostTerminalTabsCleanup();
    // 登录时失败一次 + 补跑成功一次 = 2 次。
    expect(H.deleteRemoteWorkspaceTerminalTabs).toHaveBeenCalledTimes(2);
    expect(H.setAwbTerminalTabsOwner).toHaveBeenCalledTimes(1);
    expect(H.setAwbTerminalTabsOwner).toHaveBeenCalledWith('http://cp.example|bob');
  });

  it('3. 就绪后发现账号已经又换了:不删、不改标记', async () => {
    await loginBobWhileDbClientNotReady();
    // 等待期间身份又变了(比如又登出/登了第三个账号)——这里不走完整登录流程,
    // 只改受控的"当前身份"状态,单独隔离出「补跑时核对身份」这一步的行为。
    H.storedPrevious = { operator: 'charlie', controlPlaneUrl: 'http://cp.example' };
    await runPendingAwbGhostTerminalTabsCleanup();
    // 补跑发现当前身份不是 bob,直接放弃这次目标,不会再调用删除。
    expect(H.deleteRemoteWorkspaceTerminalTabs).toHaveBeenCalledTimes(1);
    expect(H.setAwbTerminalTabsOwner).not.toHaveBeenCalled();
  });

  it('删除幽灵页签撞到非瞬时错误 → 仍按原有行为让登录失败,不会被当成"未就绪"延后', async () => {
    H.storedPrevious = { operator: 'alice', controlPlaneUrl: 'http://cp.example' };
    H.storedTerminalTabsOwner = 'http://cp.example|alice';
    H.loginAwb.mockResolvedValue({
      ...NEW_CREDENTIALS_BASE,
      operator: 'bob',
      controlPlaneUrl: 'http://cp.example',
    });
    H.deleteRemoteWorkspaceTerminalTabs.mockRejectedValueOnce(new Error('disk full'));
    const handler = getHandler('awb:login');
    await expect(handler({}, 'bob', 'pw', 'http://cp.example')).rejects.toThrow();
    expect(H.setAwbTerminalTabsOwner).not.toHaveBeenCalled();
  });
});


it('routes personal history through the control plane rather than the current node RPC', async () => {
  H.storedPrevious = { operator: 'alice', nodeAccessToken: 'token' };
  H.personalUsage.mockResolvedValueOnce({ errors: [], daily_by_engine_model: [] });
  const result = await getHandler('awb:rpc')({}, 'personal_usage_history', { days: 280 });
  expect(result).toEqual({ result: { errors: [], daily_by_engine_model: [] } });
  expect(H.personalUsage).toHaveBeenCalledWith(280);
  expect(H.nodeRpc).not.toHaveBeenCalled();
});


it('routes node leader requests to the control plane instead of the node RPC', async () => {
  H.storedPrevious = { operator: 'alice', nodeAccessToken: 'token' };
  H.nodeUsage.mockResolvedValueOnce({ allowed: true });
  const result = await getHandler('awb:rpc')({}, 'node_usage', { view: 'access' });
  expect(H.nodeUsage).toHaveBeenCalledWith({ view: 'access' });
  expect(result).toEqual({ result: { allowed: true } });
});


describe('空白项目的 renderer RPC', () => {
  it('已登录时创建工作区并通知所有窗口刷新，结果原样返回', async () => {
    H.storedPrevious = { operator: 'alice' };
    const workspace = { id: 'ws_blank', name: 'acc-blank', path: '/workspaces/acc-blank' };
    H.nodeRpc.mockResolvedValueOnce(workspace);
    await expect(getHandler('awb:rpc')({}, 'workspace_create', { name: 'acc-blank' }))
      .resolves.toEqual({ result: workspace });
    expect(H.nodeRpc).toHaveBeenCalledWith('workspace_create', { name: 'acc-blank' });
    expect(H.snapshots).toEqual([{ configured: true, operator: 'alice', nodeId: null }]);
  });

  it('未登录不创建；Server 拒绝重名时不广播成功', async () => {
    await expect(getHandler('awb:rpc')({}, 'workspace_create', { name: 'acc-blank' }))
      .rejects.toThrow('AWB session not configured');
    expect(H.nodeRpc).not.toHaveBeenCalled();
    H.storedPrevious = { operator: 'alice' };
    H.nodeRpc.mockRejectedValueOnce(new Error('workspace already exists: acc-blank'));
    await expect(getHandler('awb:rpc')({}, 'workspace_create', { name: 'acc-blank' }))
      .rejects.toThrow('workspace already exists');
    expect(H.snapshots).toEqual([]);
  });
});

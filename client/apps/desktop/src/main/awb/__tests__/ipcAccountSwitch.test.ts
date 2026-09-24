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
    storedPrevious: null as { operator: string; controlPlaneUrl?: string } | null,
    storedLastControlPlaneUrl: null as string | null,
    storedTerminalTabsOwner: null as string | null,
    loginAwb: vi.fn(),
    logoutAwbSession: vi.fn(async () => {}),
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
  BrowserWindow: { getAllWindows: () => [] },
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
  createAwbNodeClient: vi.fn(() => ({})),
  loginAwb: (...args: unknown[]) => H.loginAwb(...args),
  logoutAwbSession: () => H.logoutAwbSession(),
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
  clearAwbSessionCredentials: () =>
    H.clearAwbSessionCredentials() ?? {
      configured: false,
      operator: null,
      controlPlaneUrl: H.storedLastControlPlaneUrl ?? '',
    },
  markAwbError: vi.fn(),
  markAwbOk: vi.fn(),
  readAwbSessionCredentials: () => H.storedPrevious,
  readAwbPublic: vi.fn(),
  readAwbState: () => ({ lastControlPlaneUrl: H.storedLastControlPlaneUrl }),
  readAwbTerminalTabsOwner: () => H.storedTerminalTabsOwner,
  resolveAwbControlPlaneUrl: (
    credentials: { controlPlaneUrl?: string } | null | undefined,
    last: string | null,
  ) => credentials?.controlPlaneUrl ?? last ?? 'http://baked.example.test',
  saveAwbSessionCredentials: (c: { operator: string; controlPlaneUrl?: string }) => {
    H.saveAwbSessionCredentials(c);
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
}));

import { ipcMain } from 'electron';
import { registerAwbIpc } from '../ipc.js';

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

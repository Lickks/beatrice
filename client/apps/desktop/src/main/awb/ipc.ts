import { BrowserWindow, dialog, ipcMain } from 'electron';
import fs from 'node:fs';

import {
  type AwbClientProfile,
  type AwbPublicSnapshot,
} from '../../shared/awbProfile.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { AwbHttpClient, AwbHttpError } from './httpClient.js';
import {
  awbCreateSession,
  awbEnsureWorkspace,
  awbFsList,
  awbFsRead,
  awbSmokeTurnWrite,
  awbStartTurn,
  awbWaitTurn,
} from './sessionBridge.js';
import {
  bumpAwbProfileGeneration,
  clearAwbProfile,
  markAwbError,
  markAwbOk,
  readAwbProfile,
  readAwbPublic,
  saveAwbProfile,
} from './store.js';
import { importLocalFolderAsWorkspace } from './importLocalFolder.js';
import { findPluginPackageRoot, zipDirectoryContents } from '../skillhub/zipDirectory.js';
import { validatePluginDirectory, validatePluginZip } from '../skillhub/validatePluginPackage.js';
import { awbInstallPluginPackage, awbListPlugins, awbSetPluginEnabled, awbUninstallPlugin } from './fsBridge.js';

export const AWB_CHANGED_CHANNEL = 'awb:changed';

let registered = false;

function broadcast(snap: AwbPublicSnapshot): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue;
    try {
      win.webContents.send(AWB_CHANGED_CHANNEL, snap);
    } catch {
      // ignore
    }
  }
}

/** Profile 未变化但 Server workspace 列表变化时，复用同一通道让 renderer 重拉。 */
export function broadcastAwbWorkspaceChanged(): void {
  broadcast(readAwbPublic());
}

export function registerAwbIpc(): void {
  if (registered) return;
  registered = true;

  ipcMain.handle('awb:get', (event) => {
    assertTrustedAppRendererEvent(event);
    return readAwbPublic();
  });

  ipcMain.handle(
    'awb:login',
    async (event, serverUrlRaw: unknown, operatorRaw: unknown, passwordRaw: unknown) => {
      assertTrustedAppRendererEvent(event);
      const serverUrl = typeof serverUrlRaw === 'string' ? serverUrlRaw.trim() : '';
      const operator = typeof operatorRaw === 'string' ? operatorRaw.trim() : '';
      const password = typeof passwordRaw === 'string' ? passwordRaw : '';
      if (!serverUrl || !/^https?:\/\//i.test(serverUrl)) {
        throwIpcError('INVALID_PARAMS', 'server_url 必须是 http(s) 地址');
      }
      if (!operator) throwIpcError('INVALID_PARAMS', '账号必填');
      if (!password) throwIpcError('INVALID_PARAMS', '密码必填');
      try {
        const client = new AwbHttpClient(serverUrl, '');
        const login = await client.login(operator, password);
        const profile: AwbClientProfile = {
          serverUrl: serverUrl.replace(/\/+$/, ''),
          accessToken: login.accessToken,
          operator: login.operator,
          displayName: login.displayName,
          kind: 'login',
        };
        const { clearAwbSessionMap } = await import('./chatTransport.js');
        const { awbPollingWatchRegistry } = await import('../file-browser/awb-watch.js');
        // 先作废 in-flight 的 profile 绑定操作，再清理，防止并发操作继续跑在旧 profile 上。
        bumpAwbProfileGeneration();
        awbPollingWatchRegistry.stopAll();
        await clearAwbSessionMap();
        const snap = saveAwbProfile(profile);
        broadcast(snap);
        return snap;
      } catch (e) {
        if (e instanceof AwbHttpError) {
          throwIpcError(
            'LOGIN_FAILED',
            `${e.message}${e.code ? ` (${e.code})` : ''}`,
          );
        }
        throwIpcError('LOGIN_FAILED', e instanceof Error ? e.message : String(e));
      }
    },
  );

  ipcMain.handle('awb:logout', async (event) => {
    assertTrustedAppRendererEvent(event);
    const profile = readAwbProfile();
    let revoked = false;
    if (profile) {
      try {
        const client = new AwbHttpClient(profile.serverUrl, profile.accessToken);
        await client.logout();
        revoked = true;
      } catch {
        // 服务端不可达 / token 已吊销：本地照常清理，不阻塞登出。
      }
    }
    const { clearAwbSessionMap } = await import('./chatTransport.js');
    const { awbPollingWatchRegistry } = await import('../file-browser/awb-watch.js');
    bumpAwbProfileGeneration();
    awbPollingWatchRegistry.stopAll();
    await clearAwbSessionMap();
    const snap = clearAwbProfile();
    broadcast(snap);
    // 产品身份（profile 卡上的 operator 名字）随登出一并清掉，回到未登录卡片。
    const { clearAwbOperatorIdentity } = await import('../authManager.js');
    clearAwbOperatorIdentity();
    return { revoked, snapshot: snap };
  });

  ipcMain.handle('awb:clear', async (event) => {
    assertTrustedAppRendererEvent(event);
    const { clearAwbSessionMap } = await import('./chatTransport.js');
    const { awbPollingWatchRegistry } = await import('../file-browser/awb-watch.js');
    bumpAwbProfileGeneration();
    awbPollingWatchRegistry.stopAll();
    await clearAwbSessionMap();
    const snap = clearAwbProfile();
    broadcast(snap);
    return snap;
  });

  ipcMain.handle('awb:test-connection', async (event) => {
    assertTrustedAppRendererEvent(event);
    const profile = readAwbProfile();
    if (!profile) {
      throwIpcError('INVALID_PARAMS', 'AWB profile not configured');
    }
    try {
      const client = new AwbHttpClient(profile.serverUrl, profile.accessToken);
      await client.health();
      const who = await client.whoami();
      const snap = markAwbOk();
      broadcast(snap);
      return { ok: true as const, whoami: who, snapshot: snap };
    } catch (e) {
      const msg =
        e instanceof AwbHttpError
          ? `${e.message}${e.code ? ` (${e.code})` : ''}`
          : e instanceof Error
            ? e.message
            : String(e);
      const snap = markAwbError(msg);
      broadcast(snap);
      return { ok: false as const, error: msg, snapshot: snap };
    }
  });

  /** Main-only helpers used by later session wiring (also callable from trusted renderer). */
  ipcMain.handle('awb:rpc', async (event, methodRaw: unknown, paramsRaw: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof methodRaw !== 'string' || !methodRaw.trim()) {
      throwIpcError('INVALID_PARAMS', 'method required');
    }
    const profile = readAwbProfile();
    if (!profile) throwIpcError('INVALID_PARAMS', 'AWB profile not configured');
    const params =
      paramsRaw && typeof paramsRaw === 'object' ? (paramsRaw as Record<string, unknown>) : {};
    try {
      const client = new AwbHttpClient(profile.serverUrl, profile.accessToken);
      const result = await client.rpc(methodRaw.trim(), params);
      markAwbOk();
      return { result };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      markAwbError(msg);
      if (e instanceof AwbHttpError) {
        throwIpcError('INTERNAL', `${e.message} [${e.code}]`);
      }
      throwIpcError('INTERNAL', msg);
    }
  });

  ipcMain.handle('awb:workspace-ensure', async (event, nameRaw: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof nameRaw !== 'string' || !nameRaw.trim()) {
      throwIpcError('INVALID_PARAMS', 'workspace name required');
    }
    try {
      return await awbEnsureWorkspace(nameRaw.trim());
    } catch (e) {
      throwIpcError('INTERNAL', e instanceof Error ? e.message : String(e));
    }
  });

  ipcMain.handle(
    'awb:session-create',
    async (event, workspaceRaw: unknown, titleRaw: unknown) => {
      assertTrustedAppRendererEvent(event);
      if (typeof workspaceRaw !== 'string' || !workspaceRaw.trim()) {
        throwIpcError('INVALID_PARAMS', 'workspace required');
      }
      const title = typeof titleRaw === 'string' ? titleRaw : '';
      try {
        return await awbCreateSession(workspaceRaw.trim(), title);
      } catch (e) {
        throwIpcError('INTERNAL', e instanceof Error ? e.message : String(e));
      }
    },
  );

  ipcMain.handle(
    'awb:turn-start',
    async (event, sessionIdRaw: unknown, messageRaw: unknown) => {
      assertTrustedAppRendererEvent(event);
      if (typeof sessionIdRaw !== 'string' || !sessionIdRaw.trim()) {
        throwIpcError('INVALID_PARAMS', 'session_id required');
      }
      if (typeof messageRaw !== 'string' || !messageRaw.trim()) {
        throwIpcError('INVALID_PARAMS', 'message required');
      }
      try {
        return await awbStartTurn(sessionIdRaw.trim(), messageRaw);
      } catch (e) {
        throwIpcError('INTERNAL', e instanceof Error ? e.message : String(e));
      }
    },
  );

  ipcMain.handle('awb:turn-wait', async (event, turnIdRaw: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof turnIdRaw !== 'string' || !turnIdRaw.trim()) {
      throwIpcError('INVALID_PARAMS', 'turn_id required');
    }
    try {
      return await awbWaitTurn(turnIdRaw.trim());
    } catch (e) {
      throwIpcError('INTERNAL', e instanceof Error ? e.message : String(e));
    }
  });

  ipcMain.handle(
    'awb:fs-read',
    async (event, workspaceRaw: unknown, pathRaw: unknown) => {
      assertTrustedAppRendererEvent(event);
      if (typeof workspaceRaw !== 'string' || !workspaceRaw.trim()) {
        throwIpcError('INVALID_PARAMS', 'workspace required');
      }
      if (typeof pathRaw !== 'string' || !pathRaw.trim()) {
        throwIpcError('INVALID_PARAMS', 'path required');
      }
      try {
        return await awbFsRead(workspaceRaw.trim(), pathRaw.trim());
      } catch (e) {
        throwIpcError('INTERNAL', e instanceof Error ? e.message : String(e));
      }
    },
  );

  ipcMain.handle(
    'awb:fs-list',
    async (event, workspaceRaw: unknown, pathRaw: unknown) => {
      assertTrustedAppRendererEvent(event);
      if (typeof workspaceRaw !== 'string' || !workspaceRaw.trim()) {
        throwIpcError('INVALID_PARAMS', 'workspace required');
      }
      const path = typeof pathRaw === 'string' ? pathRaw : '';
      try {
        return await awbFsList(workspaceRaw.trim(), path);
      } catch (e) {
        throwIpcError('INTERNAL', e instanceof Error ? e.message : String(e));
      }
    },
  );

  /** LEGACY TurnRuntime smoke: full turn→fs_read without chat UI. Not product chat. */
  ipcMain.handle('awb:smoke-turn-write', async (event) => {
    assertTrustedAppRendererEvent(event);
    try {
      const result = await awbSmokeTurnWrite();
      markAwbOk();
      return result;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      markAwbError(msg);
      throwIpcError('INTERNAL', msg);
    }
  });

  /**
   * Import a local folder tree into a new AWB workspace (content at workspace root).
   * Progress events: `awb:import-local-folder-progress` on the calling webContents.
   */
  ipcMain.handle('awb:import-local-folder', async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    const body = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const localPath = typeof body.localPath === 'string' ? body.localPath : '';
    if (!localPath.trim()) {
      throwIpcError('INVALID_PARAMS', 'localPath required');
    }
    if (!readAwbProfile()) {
      throwIpcError('PRECONDITION_FAILED', 'AWB profile not configured');
    }
    try {
      const result = await importLocalFolderAsWorkspace(
        {
          localPath,
          importId: typeof body.importId === 'string' ? body.importId : undefined,
          maxFiles: typeof body.maxFiles === 'number' ? body.maxFiles : undefined,
          preferredName: typeof body.preferredName === 'string' ? body.preferredName : undefined,
        },
        event.sender,
      );
      markAwbOk();
      return result;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      markAwbError(msg);
      const code =
        e && typeof e === 'object' && 'code' in e && typeof (e as { code?: unknown }).code === 'string'
          ? String((e as { code: string }).code)
          : 'INTERNAL';
      if (code === 'NOT_FOUND' || code === 'INVALID_PARAMS' || code === 'PRECONDITION_FAILED') {
        throwIpcError(code as 'NOT_FOUND' | 'INVALID_PARAMS' | 'PRECONDITION_FAILED', msg);
      }
      throwIpcError('INTERNAL', msg);
    }
  });

  ipcMain.handle('awb:plugin-list', async (event) => {
    assertTrustedAppRendererEvent(event);
    if (!readAwbProfile()) throwIpcError('PRECONDITION_FAILED', 'AWB profile not configured');
    return awbListPlugins();
  });

  ipcMain.handle('awb:plugin-import', async (event, raw?: { mode?: unknown }) => {
    assertTrustedAppRendererEvent(event);
    if (!readAwbProfile()) throwIpcError('PRECONDITION_FAILED', 'AWB profile not configured');
    const win = BrowserWindow.fromWebContents(event.sender);
    const pickFolder = raw && typeof raw === 'object' && raw.mode === 'folder';
    const dialogOpts: Electron.OpenDialogOptions = pickFolder
      ? {
          title: '选择 Claude 插件文件夹',
          properties: ['openDirectory'],
        }
      : {
          title: '选择 Claude 插件压缩包',
          properties: ['openFile'],
          filters: [{ name: 'Plugin zip', extensions: ['zip'] }],
        };
    const picked = win ? await dialog.showOpenDialog(win, dialogOpts) : await dialog.showOpenDialog(dialogOpts);
    if (picked.canceled || !picked.filePaths[0]) {
      return { canceled: true };
    }
    const selected = picked.filePaths[0];
    const st = await fs.promises.stat(selected);
    let zipBytes: Buffer;
    if (st.isDirectory()) {
      const root = await findPluginPackageRoot(selected);
      await validatePluginDirectory(root);
      zipBytes = await zipDirectoryContents(root);
    } else {
      zipBytes = await fs.promises.readFile(selected);
      await validatePluginZip(zipBytes);
    }
    const installed = await awbInstallPluginPackage({ zipBytes, overwrite: true });
    return { canceled: false, ...installed };
  });

  ipcMain.handle('awb:plugin-uninstall', async (event, nameRaw: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (!readAwbProfile()) throwIpcError('PRECONDITION_FAILED', 'AWB profile not configured');
    const name = typeof nameRaw === 'string' ? nameRaw.trim() : '';
    if (!name) throwIpcError('INVALID_PARAMS', 'name required');
    return awbUninstallPlugin(name);
  });

  ipcMain.handle('awb:plugin-set-enabled', async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (!readAwbProfile()) throwIpcError('PRECONDITION_FAILED', 'AWB profile not configured');
    const params = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const name = typeof params.name === 'string' ? params.name.trim() : '';
    if (!name) throwIpcError('INVALID_PARAMS', 'name required');
    return awbSetPluginEnabled(name, Boolean(params.enabled));
  });
}

/** For main-process callers (session host) without IPC. */
export function getAwbHttpClientOrNull(): AwbHttpClient | null {
  const p = readAwbProfile();
  if (!p) return null;
  return new AwbHttpClient(p.serverUrl, p.accessToken);
}

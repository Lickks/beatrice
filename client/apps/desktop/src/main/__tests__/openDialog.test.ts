import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  app: { isPackaged: false, getPath: (_name: string): string => '' },
  showOpenDialog: vi.fn(),
}));

vi.mock('electron', () => ({
  app: mocks.app,
  dialog: { showOpenDialog: mocks.showOpenDialog },
}));

import { DIALOG_RESPONSE_FILE, showOpenDialog } from '../openDialog';

describe('showOpenDialog 验收注入', () => {
  let userData: string;
  let responseFile: string;
  const nativeResult = { canceled: true, filePaths: [] };

  beforeEach(() => {
    userData = fs.mkdtempSync(path.join(os.tmpdir(), 'open-dialog-'));
    responseFile = path.join(userData, DIALOG_RESPONSE_FILE);
    mocks.app.getPath = () => userData;
    mocks.showOpenDialog.mockReset().mockResolvedValue(nativeResult);
  });

  afterEach(() => {
    fs.rmSync(userData, { recursive: true, force: true });
  });

  it('非打包版读取预设结果并立即删除文件', async () => {
    mocks.app.isPackaged = false;
    fs.writeFileSync(responseFile, JSON.stringify({ filePaths: ['C:\\proj\\demo'] }));

    await expect(showOpenDialog(null, { properties: ['openDirectory'] })).resolves.toEqual({
      canceled: false,
      filePaths: ['C:\\proj\\demo'],
    });
    expect(fs.existsSync(responseFile)).toBe(false);
    expect(mocks.showOpenDialog).not.toHaveBeenCalled();

    // 一次性：第二次回到原生框
    await expect(showOpenDialog(null, { properties: ['openFile'] })).resolves.toBe(nativeResult);
  });

  it('非打包版没有预设文件时照常弹原生框，并带上父窗口', async () => {
    mocks.app.isPackaged = false;
    const win = {} as Electron.BaseWindow;
    const opts = { properties: ['openFile' as const] };

    await expect(showOpenDialog(win, opts)).resolves.toBe(nativeResult);
    expect(mocks.showOpenDialog).toHaveBeenCalledWith(win, opts);
  });

  it('打包版忽略预设文件，也不删除它', async () => {
    mocks.app.isPackaged = true;
    fs.writeFileSync(responseFile, JSON.stringify({ filePaths: ['C:\\x'] }));
    const opts = { properties: ['openFile' as const] };

    await expect(showOpenDialog(null, opts)).resolves.toBe(nativeResult);
    expect(mocks.showOpenDialog).toHaveBeenCalledWith(opts);
    expect(fs.existsSync(responseFile)).toBe(true);
  });
});

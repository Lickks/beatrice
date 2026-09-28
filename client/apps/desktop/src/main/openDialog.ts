import fs from 'node:fs';
import path from 'node:path';
import {
  app,
  dialog,
  type BaseWindow,
  type OpenDialogOptions,
  type OpenDialogReturnValue,
} from 'electron';

/**
 * 验收用例预设文件框结果的文件名，放在 userData 下。内容 `{ "filePaths": ["C:\\..."] }`。
 * 只在非打包版生效，读到即删（一次性）；原生文件框 Playwright 点不了，靠它绕过。
 */
export const DIALOG_RESPONSE_FILE = 'acc-dialog-response.json';

function takeInjectedResponse(): OpenDialogReturnValue | null {
  // 只认显式的 false：真 Electron 恒为布尔值，各测试的 electron mock 没这个字段时不碰磁盘。
  if (app.isPackaged !== false) return null;
  const file = path.join(app.getPath('userData'), DIALOG_RESPONSE_FILE);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  fs.rmSync(file, { force: true });
  const filePaths = (JSON.parse(raw) as { filePaths?: unknown }).filePaths;
  if (!Array.isArray(filePaths) || !filePaths.every((p) => typeof p === 'string')) {
    throw new Error(`${DIALOG_RESPONSE_FILE}: filePaths must be a string array`);
  }
  return { canceled: false, filePaths };
}

/** 所有给渲染层用的打开文件 / 文件夹框都走这里，替代 `dialog.showOpenDialog`。 */
export async function showOpenDialog(
  win: BaseWindow | null | undefined,
  options: OpenDialogOptions,
): Promise<OpenDialogReturnValue> {
  const injected = takeInjectedResponse();
  if (injected) return injected;
  return win ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options);
}

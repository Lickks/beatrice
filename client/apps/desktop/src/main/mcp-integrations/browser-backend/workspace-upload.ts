import fs from 'node:fs/promises';
import path from 'node:path';
import type { BrowserControlResult } from '@cindy/browser-control-runtime';
import {
  isBlockedFile,
  MAX_FILE_BYTES,
  MAX_FILE_COUNT,
  MAX_TOTAL_BYTES,
} from './rsb-webview-upload-policy.js';

const RETENTION_MS = 24 * 60 * 60 * 1000;

function workspaceFile(raw: string): { source: string; name: string } {
  const source = raw.replace(/\\/g, '/');
  const parts = source.split('/');
  if (parts.some(part => !part || part === '..' || part === '.' || part.includes(':') || part.includes('\0'))
    || source !== source.trim()) {
    throw new Error(`请使用当前工作区的相对文件路径：${raw}`);
  }
  if (isBlockedFile(source)) throw new Error(`浏览器禁止上传此文件：${raw}`);
  const name = parts[parts.length - 1];
  // Windows devices, ADS and normalized names cannot be staged under their original name.
  // eslint-disable-next-line no-control-regex
  if (process.platform === 'win32' && (/[\u0000-\u001f<>"|?*]|[. ]$/.test(name)
    || /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(name))) {
    throw new Error(`本机无法保留此文件名：${name}`);
  }
  return { source, name };
}

type Download = (source: string, onChunk: (chunk: Uint8Array) => Promise<void>) => Promise<void>;

export class BrowserWorkspaceUploads {
  private readonly retained = new Map<string, NodeJS.Timeout>();

  constructor(private readonly onCleanupError: (error: unknown) => void) {}

  private async remove(directory: string): Promise<void> {
    await fs.rm(directory, { recursive: true, force: true }).catch(this.onCleanupError);
  }

  async upload(
    root: string,
    workspacePaths: string[],
    download: Download,
    dispatch: (paths: string[]) => Promise<BrowserControlResult>,
    signal?: AbortSignal,
  ): Promise<BrowserControlResult> {
    if (!workspacePaths.length || workspacePaths.length > MAX_FILE_COUNT) {
      throw new Error(`一次可以上传 1 至 ${MAX_FILE_COUNT} 个文件`);
    }
    const files = workspacePaths.map(workspaceFile);
    signal?.throwIfAborted();
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    const directory = await fs.mkdtemp(path.join(root, 'workspace-upload-'));
    const paths: string[] = [];
    let totalBytes = 0;
    try {
      for (const [index, { source, name }] of files.entries()) {
        signal?.throwIfAborted();
        const subdirectory = path.join(directory, String(index));
        await fs.mkdir(subdirectory, { mode: 0o700 });
        const destination = path.join(subdirectory, name);
        const handle = await fs.open(destination, 'wx', 0o600);
        let fileBytes = 0;
        try {
          await download(source, async (chunk) => {
            signal?.throwIfAborted();
            fileBytes += chunk.byteLength;
            totalBytes += chunk.byteLength;
            if (fileBytes > MAX_FILE_BYTES || totalBytes > MAX_TOTAL_BYTES) {
              throw new Error('超过单文件 100 MiB 或整批 500 MiB 的上传限制');
            }
            await handle.writeFile(chunk);
          });
        } catch (error) {
          throw new Error(`无法准备工作区文件 ${source}：${error instanceof Error ? error.message : String(error)}`);
        } finally {
          await handle.close();
        }
        paths.push(destination);
      }
      signal?.throwIfAborted();
      const result = await dispatch(paths);
      if (result.ok) {
        // Selecting files may precede the page reading them, e.g. until form submission.
        const timer = setTimeout(() => {
          this.retained.delete(directory);
          void this.remove(directory);
        }, RETENTION_MS);
        timer.unref();
        this.retained.set(directory, timer);
      }
      return result;
    } finally {
      if (!this.retained.has(directory)) await this.remove(directory);
    }
  }

  async dispose(): Promise<void> {
    const batches = [...this.retained];
    this.retained.clear();
    await Promise.all(batches.map(async ([directory, timer]) => {
      clearTimeout(timer);
      await this.remove(directory);
    }));
  }
}

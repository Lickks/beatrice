import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { DownloadError, type ProgressEvent } from './downloader/types';
import { createStreamingHasher } from './downloader/integrity';

export function resolveSharedUpdateFile(directory: string, file: string, platform = process.platform): string {
  if (typeof directory !== 'string' || directory.length > 512 ||
      !/^[a-z0-9][a-z0-9._-]{0,195}\.zip$/i.test(file)) {
    throw new DownloadError('INVALID_ARG', 'Invalid shared update path');
  }
  if (platform === 'win32' && directory.startsWith('\\\\') && !/[<>:"/|?*\x00-\x1f]/.test(directory)) {
    const [host, ...parts] = directory.slice(2).split('\\');
    if (/^[a-z0-9][a-z0-9.-]*$/i.test(host) &&
        parts.length > 0 && parts.every(part => part && !/[. ]$/.test(part))) {
      return path.win32.join(directory, file);
    }
  }
  if (platform === 'darwin' && directory.startsWith('/Volumes/') && !/[\\\x00-\x1f]/.test(directory)) {
    const parts = directory.slice('/Volumes/'.length).split('/');
    if (parts.every(part => part && part !== '.' && part !== '..')) {
      return path.posix.join(directory, file);
    }
  }
  throw new DownloadError('INVALID_ARG', 'Invalid shared update directory');
}

export async function downloadSharedUpdate(
  source: string,
  targetPath: string,
  sha256: string,
  expectedSize: number,
  signal: AbortSignal,
  onProgress: (event: ProgressEvent) => void,
): Promise<{ path: string; size: number }> {
  if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0 || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new DownloadError('INVALID_ARG', 'Invalid shared update metadata');
  }
  signal.throwIfAborted();
  await mkdir(path.dirname(targetPath), { recursive: true });
  const partial = `${targetPath}.${randomUUID()}.part`;
  const hasher = createStreamingHasher(null);
  const stall = new AbortController();
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  function resetTimeout() {
    clearTimeout(timer);
    timer = setTimeout(() => stall.abort(), 30_000);
  }
  let loaded = 0;
  const verify = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      loaded += chunk.length;
      if (loaded > expectedSize) {
        callback(new DownloadError('CHECKSUM', 'Shared update size does not match the manifest'));
        return;
      }
      resetTimeout();
      void hasher.update(chunk).then(() => {
        onProgress({
          loaded,
          total: expectedSize,
          percent: loaded / expectedSize * 100,
          speedBps: loaded * 1000 / Math.max(1, Date.now() - started),
        });
        callback(null, chunk);
      }).catch(callback);
    },
  });
  resetTimeout();
  try {
    await pipeline(fs.createReadStream(source), verify, fs.createWriteStream(partial, { flags: 'wx' }), {
      signal: AbortSignal.any([signal, stall.signal]),
    });
    if (loaded !== expectedSize || await hasher.digest() !== sha256) {
      throw new DownloadError('CHECKSUM', 'Shared update does not match the manifest');
    }
    signal.throwIfAborted();
    await rename(partial, targetPath);
    return { path: targetPath, size: loaded };
  } catch (err) {
    if (err instanceof DownloadError) throw err;
    const cause = err as NodeJS.ErrnoException;
    const code = signal.aborted ? 'ABORTED' : cause.code === 'ENOSPC' ? 'DISK' : 'NETWORK';
    throw new DownloadError(code, 'Could not copy the shared update', cause);
  } finally {
    clearTimeout(timer);
    await rm(partial, { force: true }).catch(() => {});
  }
}

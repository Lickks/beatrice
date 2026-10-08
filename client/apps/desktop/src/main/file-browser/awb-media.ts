import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

import { extractMediaPathQuery } from '../../shared/remoteMediaUrl.js';
import { toWorkdirRel } from '../../shared/workdirPath.js';
import {
  awbDownloadFileWithContext,
  awbPersonalDownloadWithContext,
  awbPersonalStatWithContext,
  awbStatWithContext,
  captureBoundAwbFsContext,
  isAwbNotFoundError,
  isAwbOutOfScopeError,
} from '../awb/fsBridge.js';
import { isAwbCredentialsContextCurrent } from '../awb/store.js';
import { createLogger } from '../logger.js';
import { fetchRemoteFileToCache, type FetchProgressFn } from './remote-file-cache.js';
import { MIME_BY_EXT, serveCachedFile } from './ssh-media.js';

const log = createLogger('file-browser/awb-media');
const noopProgress: FetchProgressFn = () => undefined;

export interface AwbMediaDeps {
  stat: (
    workdir: string,
    relPath: string,
  ) => Promise<{ relPath: string; type: 'file' | 'directory'; size: number; mtimeMs: number }>;
  downloadFile: (
    workdir: string,
    relPath: string,
    onChunk: (chunk: Uint8Array) => Promise<void>,
  ) => Promise<void>;
  /** 工作区外、个人根内的绝对路径;个人根之外由 Server 拒绝。 */
  personalStat: (absPath: string) => Promise<{ type: 'file' | 'directory'; size: number; mtimeMs: number }>;
  personalDownload: (absPath: string, onChunk: (chunk: Uint8Array) => Promise<void>) => Promise<void>;
  isContextCurrent: () => boolean;
  fetchToCache: typeof fetchRemoteFileToCache;
  cacheEndpointId: () => string;
}

function defaultDeps(): AwbMediaDeps {
  const context = captureBoundAwbFsContext();
  return {
    stat: (workdir, relPath) => awbStatWithContext(context, workdir, relPath),
    downloadFile: (workdir, relPath, onChunk) =>
      awbDownloadFileWithContext(context, workdir, relPath, onChunk),
    personalStat: (absPath) => awbPersonalStatWithContext(context, absPath),
    personalDownload: (absPath, onChunk) => awbPersonalDownloadWithContext(context, absPath, onChunk),
    isContextCurrent: () => isAwbCredentialsContextCurrent(context),
    fetchToCache: fetchRemoteFileToCache,
    cacheEndpointId: () => context.endpointId,
  };
}

export async function serveAwbRemoteMedia(
  origin: { workdir: string },
  origUrl: string,
  rangeHeader: string | null,
  deps: AwbMediaDeps = defaultDeps(),
): Promise<Response> {
  const absPath = extractMediaPathQuery(origUrl);
  if (!absPath) return new Response(null, { status: 400 });
  const relPath = toWorkdirRel(origin.workdir, absPath);
  // 工作区外的 Server 绝对路径(scratchpad、~/tmp)走个人根通道,缓存身份与聊天里
  // 点开工作区外文件那一路一致(workdir 空 + 绝对路径作 relPath)。
  const personal = !relPath && absPath.startsWith('/');
  if (!relPath && !personal) return new Response(null, { status: 403 });
  const target = relPath ?? absPath;
  const mime = MIME_BY_EXT[path.posix.extname(target).toLowerCase()];
  if (!mime) return new Response(null, { status: 415 });
  const statTarget = () => (personal ? deps.personalStat(absPath) : deps.stat(origin.workdir, target));
  const download = (onChunk: (chunk: Uint8Array) => Promise<void>) =>
    personal ? deps.personalDownload(absPath, onChunk) : deps.downloadFile(origin.workdir, target, onChunk);

  try {
    const stat = await statTarget();
    if (stat.type !== 'file') return new Response(null, { status: 404 });
    const cachePath = await deps.fetchToCache(
      {
        transport: 'ssh',
        endpointId: deps.cacheEndpointId(),
        workdir: personal ? '' : origin.workdir,
        relPath: target,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      },
      async (destPath, progress) => {
        const handle = await fsPromises.open(destPath, 'w');
        let received = 0;
        try {
          await download(async (chunk) => {
            await handle.write(chunk);
            received += chunk.byteLength;
            progress(Math.min(received, stat.size), stat.size, 'download');
          });
        } finally {
          await handle.close();
        }
      },
      noopProgress,
    );
    // Cache hit can return old-profile bytes without invoking the guarded
    // downloader; never serve them after a profile switch.
    if (!deps.isContextCurrent()) {
      log.warn('awb media aborted: session credentials changed during fetch', { relPath: target });
      return new Response(null, { status: 502 });
    }
    return serveCachedFile(cachePath, stat.size, mime, rangeHeader);
  } catch (error) {
    if (isAwbOutOfScopeError(error)) return new Response(null, { status: 403 });
    if (isAwbNotFoundError(error)) return new Response(null, { status: 404 });
    log.warn('awb remote media fetch failed', { relPath: target, error: String(error) });
    return new Response(null, { status: 502 });
  }
}

import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

import { extractMediaPathQuery } from '../../shared/remoteMediaUrl.js';
import { toWorkdirRel } from '../../shared/workdirPath.js';
import {
  awbDownloadFileWithContext,
  awbStatWithContext,
  captureBoundAwbFsContext,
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
  if (!relPath) return new Response(null, { status: 403 });
  const mime = MIME_BY_EXT[path.posix.extname(relPath).toLowerCase()];
  if (!mime) return new Response(null, { status: 415 });

  try {
    const stat = await deps.stat(origin.workdir, relPath);
    if (stat.type !== 'file') return new Response(null, { status: 404 });
    const cachePath = await deps.fetchToCache(
      {
        transport: 'ssh',
        endpointId: deps.cacheEndpointId(),
        workdir: origin.workdir,
        relPath,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      },
      async (destPath, progress) => {
        const handle = await fsPromises.open(destPath, 'w');
        let received = 0;
        try {
          await deps.downloadFile(origin.workdir, relPath, async (chunk) => {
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
      log.warn('awb media aborted: session credentials changed during fetch', { relPath });
      return new Response(null, { status: 502 });
    }
    return serveCachedFile(cachePath, stat.size, mime, rangeHeader);
  } catch (error) {
    log.warn('awb remote media fetch failed', { relPath, error: String(error) });
    return new Response(null, { status: 502 });
  }
}

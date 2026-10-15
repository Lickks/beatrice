import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

import { extractMediaPathQuery } from '../../shared/remoteMediaUrl.js';
import { toWorkdirRel } from '../../shared/workdirPath.js';
import {
  awbDownloadFileWithContext,
  awbOpenRangeWithContext,
  awbPersonalDownloadWithContext,
  awbPersonalStatWithContext,
  awbStatWithContext,
  captureBoundAwbFsContext,
  isAwbNotFoundError,
  isAwbOutOfScopeError,
} from '../awb/fsBridge.js';
import { sshDownloadFileAbs, sshStatAbs } from '../awb/sshFsBridge.js';
import { isAwbCredentialsContextCurrent } from '../awb/store.js';
import { createLogger } from '../logger.js';
import { fetchRemoteFileToCache, type FetchProgressFn } from './remote-file-cache.js';
import { MIME_BY_EXT, serveCachedFile } from './ssh-media.js';

const log = createLogger('file-browser/awb-media');
const noopProgress: FetchProgressFn = () => undefined;

type MediaStat = { type: 'file' | 'directory'; size: number; mtimeMs: number };
type OnChunk = (chunk: Uint8Array) => Promise<void>;

export interface AwbMediaDeps {
  stat: (workdir: string, relPath: string) => Promise<MediaStat & { relPath: string }>;
  downloadFile: (workdir: string, relPath: string, onChunk: OnChunk) => Promise<void>;
  /** 工作区外、个人根内的绝对路径;个人根之外由 Server 拒绝。 */
  personalStat: (absPath: string) => Promise<MediaStat>;
  personalDownload: (absPath: string, onChunk: OnChunk) => Promise<void>;
  /** 按 Range 直取节点字节;workdir 为 null 时 path 是个人根内的绝对路径。 */
  openRange: (workdir: string | null, path: string, range: string | null) => Promise<Response>;
  /** SSH 项目那台机器上的绝对路径(经 Server 的 ssh_fs_* 转发)。 */
  sshStat: (workdir: string, absPath: string) => Promise<MediaStat>;
  sshDownload: (workdir: string, absPath: string, onChunk: OnChunk) => Promise<void>;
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
    openRange: (workdir, p, range) => awbOpenRangeWithContext(context, workdir, p, range),
    sshStat: (workdir, absPath) => sshStatAbs(workdir, absPath),
    sshDownload: async (workdir, absPath, onChunk) => {
      await sshDownloadFileAbs(workdir, absPath, onChunk);
    },
    isContextCurrent: () => isAwbCredentialsContextCurrent(context),
    fetchToCache: fetchRemoteFileToCache,
    cacheEndpointId: () => context.endpointId,
  };
}

/** 一处取图来源:stat/download 加上它在远程文件缓存里的身份。 */
interface MediaSource {
  endpointId: string;
  workdir: string;
  relPath: string;
  stat: () => Promise<MediaStat>;
  download: (onChunk: OnChunk) => Promise<void>;
  /** 有它的来源,音视频按播放器的 Range 直取,不整段落缓存。 */
  openRange?: (range: string | null) => Promise<Response>;
}

/** 节点的 200/206 原样转给播放器,只把 Content-Type 换成真实媒体类型。 */
async function streamFromSource(
  openRange: NonNullable<MediaSource['openRange']>,
  mime: string,
  rangeHeader: string | null,
): Promise<Response> {
  const upstream = await openRange(rangeHeader);
  const headers: Record<string, string> = { 'Content-Type': mime, 'Accept-Ranges': 'bytes' };
  for (const name of ['content-length', 'content-range']) {
    const value = upstream.headers.get(name);
    if (value) headers[name] = value;
  }
  return new Response(upstream.body, { status: upstream.status, headers });
}

/** stat 失败直接抛给调用方,由它决定换下一个来源还是报错。 */
async function serveFromSource(
  source: MediaSource,
  mime: string,
  rangeHeader: string | null,
  deps: AwbMediaDeps,
): Promise<Response> {
  if (source.openRange && /^(video|audio)\//.test(mime)) {
    return streamFromSource(source.openRange, mime, rangeHeader);
  }
  const stat = await source.stat();
  if (stat.type !== 'file') return new Response(null, { status: 404 });
  const cachePath = await deps.fetchToCache(
    {
      transport: 'ssh',
      endpointId: source.endpointId,
      workdir: source.workdir,
      relPath: source.relPath,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    },
    async (destPath, progress) => {
      const handle = await fsPromises.open(destPath, 'w');
      let received = 0;
      try {
        await source.download(async (chunk) => {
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
    log.warn('awb media aborted: session credentials changed during fetch', { relPath: source.relPath });
    return new Response(null, { status: 502 });
  }
  return serveCachedFile(cachePath, stat.size, mime, rangeHeader);
}

function errorResponse(error: unknown, relPath: string): Response {
  if (isAwbOutOfScopeError(error)) return new Response(null, { status: 403 });
  if (isAwbNotFoundError(error)) return new Response(null, { status: 404 });
  log.warn('awb remote media fetch failed', { relPath, error: String(error) });
  return new Response(null, { status: 502 });
}

/**
 * 工作区外的 Server 绝对路径(scratchpad、~/tmp)走个人根通道,缓存身份与聊天里
 * 点开工作区外文件那一路一致(workdir 空 + 绝对路径作 relPath)。
 */
function personalSource(absPath: string, deps: AwbMediaDeps): MediaSource {
  return {
    endpointId: deps.cacheEndpointId(),
    workdir: '',
    relPath: absPath,
    stat: () => deps.personalStat(absPath),
    download: (onChunk) => deps.personalDownload(absPath, onChunk),
    openRange: (range) => deps.openRange(null, absPath, range),
  };
}

function mimeOf(p: string): string | undefined {
  return MIME_BY_EXT[path.posix.extname(p).toLowerCase()];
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
  if (!relPath && !absPath.startsWith('/')) return new Response(null, { status: 403 });
  const mime = mimeOf(relPath ?? absPath);
  if (!mime) return new Response(null, { status: 415 });
  const source: MediaSource = relPath
    ? {
        endpointId: deps.cacheEndpointId(),
        workdir: origin.workdir,
        relPath,
        stat: () => deps.stat(origin.workdir, relPath),
        download: (onChunk) => deps.downloadFile(origin.workdir, relPath, onChunk),
        openRange: (range) => deps.openRange(origin.workdir, relPath, range),
      }
    : personalSource(absPath, deps);
  try {
    return await serveFromSource(source, mime, rangeHeader, deps);
  } catch (error) {
    return errorResponse(error, source.relPath);
  }
}

/**
 * SSH 项目(`ssh://host/dir`)消息里的绝对路径:先在那台机器上找(与聊天里点开
 * 工作区外文件同口径),找不到再去 Server 个人目录 —— agent 跑在 Server 上,自己
 * 生成的图(scratchpad)在那里。
 */
export async function serveAwbSshProjectMedia(
  origin: { remoteHostId: string; workdir: string },
  origUrl: string,
  rangeHeader: string | null,
  deps: AwbMediaDeps = defaultDeps(),
): Promise<Response> {
  const absPath = extractMediaPathQuery(origUrl);
  if (!absPath) return new Response(null, { status: 400 });
  if (!absPath.startsWith('/')) return new Response(null, { status: 403 });
  const mime = mimeOf(absPath);
  if (!mime) return new Response(null, { status: 415 });
  const sshSource: MediaSource = {
    endpointId: origin.remoteHostId,
    workdir: '',
    relPath: absPath,
    stat: () => deps.sshStat(origin.workdir, absPath),
    download: (onChunk) => deps.sshDownload(origin.workdir, absPath, onChunk),
  };
  try {
    const response = await serveFromSource(sshSource, mime, rangeHeader, deps);
    if (response.status !== 404) return response;
  } catch {
    // SSH 机器上没有(或够不着)→ 退到 Server 个人目录。
  }
  try {
    return await serveFromSource(personalSource(absPath, deps), mime, rangeHeader, deps);
  } catch (error) {
    return errorResponse(error, absPath);
  }
}

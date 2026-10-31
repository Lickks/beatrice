/**
 * Team 模式的控制面 HTTP 通道（main 进程）。
 *
 * 渲染进程只拿得到 `/team/v1/...` 的结果，节点票留在 main（与 AWB 其它通道一致）。
 * 401 先拿当前票换一枚新的再重试一次（换票被拒时 refreshAwbSession 统一回登录页）。
 */
import http from 'node:http';
import https from 'node:https';

import { getAwbControlPlaneUrl, refreshAwbSession } from '../awb/controlPlane.js';
import { readAwbSessionCredentials, resolveAwbControlPlaneUrl } from '../awb/store.js';

export class TeamHttpError extends Error {
  readonly code: string;
  readonly status: number;
  readonly data: unknown;

  constructor(message: string, code = 'team_error', status = 0, data?: unknown) {
    super(message);
    this.name = 'TeamHttpError';
    this.code = code;
    this.status = status;
    this.data = data;
  }
}

export const TEAM_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type TeamMethod = (typeof TEAM_METHODS)[number];

const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 120_000;

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

export interface TeamEndpoint {
  baseUrl: string;
  token: string;
}

export function currentTeamEndpoint(): TeamEndpoint {
  const creds = readAwbSessionCredentials();
  if (!creds) throw new TeamHttpError('not signed in', 'not_configured', 401);
  let baseUrl: string;
  try {
    baseUrl = resolveAwbControlPlaneUrl(creds);
  } catch {
    baseUrl = getAwbControlPlaneUrl();
  }
  return { baseUrl: baseUrl.replace(/\/+$/, ''), token: creds.nodeAccessToken };
}

export function requestRaw(
  url: string,
  options: { method: string; headers?: Record<string, string>; body?: Buffer | null; timeoutMs?: number; maxResponseBytes?: number },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(
      u,
      { method: options.method, headers: options.headers, timeout: options.timeoutMs ?? REQUEST_TIMEOUT_MS },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > Math.min(options.maxResponseBytes ?? MAX_RESPONSE_BYTES, MAX_RESPONSE_BYTES)) {
            req.destroy(new TeamHttpError('response too large', 'response_too_large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new TeamHttpError('request timed out', 'timeout')));
    req.on('error', (err) => reject(err instanceof TeamHttpError ? err : new TeamHttpError(err.message, 'network')));
    if (options.body) req.write(options.body);
    req.end();
  });
}

function parseEnvelope<T>(res: RawResponse): T {
  let json: Record<string, unknown> | null = null;
  try {
    json = res.body.length ? (JSON.parse(res.body.toString('utf8')) as Record<string, unknown>) : null;
  } catch {
    json = null;
  }
  if (res.status < 200 || res.status >= 300) {
    const message = typeof json?.error === 'string' ? json.error : `request failed (${res.status})`;
    const code = typeof json?.code === 'string' ? json.code : 'request_failed';
    throw new TeamHttpError(message, code, res.status, json?.data);
  }
  return (json && 'result' in json ? json.result : json) as T;
}

async function withRefresh<T>(send: (endpoint: TeamEndpoint) => Promise<T>): Promise<T> {
  try {
    return await send(currentTeamEndpoint());
  } catch (error) {
    if (!(error instanceof TeamHttpError) || error.status !== 401 || error.code === 'not_configured') throw error;
    await refreshAwbSession();
    return send(currentTeamEndpoint());
  }
}

export function assertTeamPath(path: unknown): string {
  if (typeof path !== 'string' || !path.startsWith('/team/v1/') || path.includes('..')) {
    throw new TeamHttpError('invalid team path', 'invalid_path', 400);
  }
  return path;
}

/** JSON 请求，返回服务端 `{result}` 里的值。 */
export function teamRequest<T = unknown>(method: TeamMethod, path: string, body?: unknown): Promise<T> {
  assertTeamPath(path);
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
  return withRefresh(async ({ baseUrl, token }) => {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(payload.length);
    }
    return parseEnvelope<T>(await requestRaw(baseUrl + path, { method, headers, body: payload }));
  });
}

/** 上传原始字节到 `/team/v1/spaces/{id}/blobs`，返回 blob 视图。 */
export function teamUploadBlob<T = unknown>(
  spaceId: string,
  file: { filename: string; contentType?: string; data: Buffer },
): Promise<T> {
  const path = `/team/v1/spaces/${encodeURIComponent(spaceId)}/blobs`;
  return withRefresh(async ({ baseUrl, token }) =>
    parseEnvelope<T>(
      await requestRaw(baseUrl + path, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': file.contentType || 'application/octet-stream',
          'Content-Length': String(file.data.length),
          'X-Filename': encodeURIComponent(file.filename),
        },
        body: file.data,
        timeoutMs: 600_000,
      }),
    ),
  );
}

/** 下载 `/team/v1/blobs/{id}` 的原始字节。 */
export function teamDownloadBlob(blobId: string): Promise<Buffer> {
  const path = `/team/v1/blobs/${encodeURIComponent(blobId)}`;
  return withRefresh(async ({ baseUrl, token }) => {
    const res = await requestRaw(baseUrl + path, { method: 'GET', headers: { Authorization: `Bearer ${token}` } });
    if (res.status < 200 || res.status >= 300) parseEnvelope(res);
    return res.body;
  });
}

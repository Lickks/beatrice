/**
 * Minimal AWB HTTP client for desktop main.
 *
 * Uses Node http/https (not Electron/undici global fetch) so loopback
 * `http://127.0.0.1:8788` is never mangled by system-proxy / env proxy paths.
 * Bare `fetch` previously returned a 200 body with `result: null`, which then
 * NPE'd at `res.entries` and made `@` file scan empty.
 */

import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';

export class AwbHttpError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(message: string, code = 'awb_error', status = 0) {
    super(message);
    this.name = 'AwbHttpError';
    this.code = code;
    this.status = status;
  }
}

type JsonObject = Record<string, unknown>;

interface NodeRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer | Uint8Array | null;
  signal?: AbortSignal;
  /** When true, return raw body Buffer instead of parsing JSON. */
  raw?: boolean;
}

interface NodeJsonResponse<T> {
  status: number;
  headers: http.IncomingHttpHeaders;
  json: T | null;
  rawText: string;
}

interface AwbEndpoint {
  baseUrl: string;
  accessToken: string;
}

type AwbEndpointProvider = () => AwbEndpoint;
type AwbRefresh = () => Promise<unknown>;

/**
 * Ceiling applied to every `rpc()` call that does not ask for its own budget.
 * Heavy RPCs (`ssh_fs_tree` / `ssh_fs_grep`) pass a larger node-aware value;
 * everything else just needs to stop spinning forever.
 */
export const DEFAULT_RPC_TIMEOUT_MS = 600_000;

export interface AwbJsonRequestOptions {
  method?: string;
  authenticated?: boolean;
  body?: Record<string, unknown>;
}

function joinUrl(base: string, path: string): string {
  const b = base.replace(/\/+$/, '');
  const p = path.startsWith('/') ? path : `/${path}`;
  return `${b}${p}`;
}

/**
 * Low-level request that always direct-connects (no proxy agent).
 * Prefer this for AWB Server which is almost always loopback.
 */
function nodeRequest(
  urlStr: string,
  opts: NodeRequestOptions = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    let u: URL;
    try {
      u = new URL(urlStr);
    } catch (err) {
      reject(err);
      return;
    }
    const isHttps = u.protocol === 'https:';
    const lib = isHttps ? https : http;
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    const body = opts.body ?? null;
    if (body && !headers['Content-Length'] && !headers['content-length']) {
      const len = typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength;
      headers['Content-Length'] = String(len);
    }
    const req = lib.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (isHttps ? 443 : 80),
        path: `${u.pathname}${u.search}`,
        method: opts.method || 'GET',
        headers,
        // Never use HTTP(S)_PROXY for AWB — server is operator-local.
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    if (opts.signal) {
      if (opts.signal.aborted) {
        req.destroy(new Error('aborted'));
        return;
      }
      const onAbort = () => req.destroy(new Error('aborted'));
      opts.signal.addEventListener('abort', onAbort, { once: true });
      req.on('close', () => opts.signal?.removeEventListener('abort', onAbort));
    }
    if (body) req.write(body);
    req.end();
  });
}

async function nodeJson<T>(
  urlStr: string,
  opts: NodeRequestOptions = {},
): Promise<NodeJsonResponse<T>> {
  const res = await nodeRequest(urlStr, opts);
  const rawText = res.body.toString('utf8');
  let json: T | null = null;
  if (rawText.trim()) {
    try {
      json = JSON.parse(rawText) as T;
    } catch {
      json = null;
    }
  }
  return { status: res.status, headers: res.headers, json, rawText };
}

export class AwbHttpClient {
  private readonly endpointProvider: AwbEndpointProvider;
  private readonly refresh: AwbRefresh | null;

  constructor(endpoint: string | AwbEndpointProvider, accessTokenOrRefresh: string | AwbRefresh) {
    if (typeof endpoint === 'string') {
      const baseUrl = endpoint.replace(/\/+$/, '');
      const accessToken = typeof accessTokenOrRefresh === 'string' ? accessTokenOrRefresh : '';
      this.endpointProvider = () => ({ baseUrl, accessToken });
      this.refresh = typeof accessTokenOrRefresh === 'function' ? accessTokenOrRefresh : null;
    } else {
      this.endpointProvider = endpoint;
      this.refresh = typeof accessTokenOrRefresh === 'function' ? accessTokenOrRefresh : null;
    }
  }

  get serverUrl(): string {
    return this.endpointProvider().baseUrl.replace(/\/+$/, '');
  }

  get accessToken(): string {
    return this.endpointProvider().accessToken;
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.accessToken}`,
      ...(extra ?? {}),
    };
  }

  private async withNodeRefresh<T>(request: () => Promise<T>): Promise<T> {
    try {
      return await request();
    } catch (error) {
      if (!(error instanceof AwbHttpError) || error.status !== 401 || !this.refresh) throw error;
      // 会话被撤销（登出 / 改密码 / 停用）换票也救不回来 —— 服务端比的是撤销计数，
      // 再拿旧票去换只会再被拒一次。直接抛上去让上层清登录态、要求重新登录。
      if (error.code === 'auth_session_revoked') throw error;
      // auth_assignment_stale（迁移换了归属）与票自然过期，都是换一次新的就好。
      await this.refresh();
      return request();
    }
  }

  async requestJson<T = Record<string, unknown>>(
    path: string,
    options: AwbJsonRequestOptions = {},
  ): Promise<T> {
    const endpoint = this.serverUrl;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (options.authenticated) Object.assign(headers, this.authHeaders());
    const r = await nodeJson<T & { error?: string; code?: string }>(joinUrl(endpoint, path), {
      method: options.method ?? 'GET',
      headers,
      body: options.body === undefined ? null : JSON.stringify(options.body),
    });
    if (r.status < 200 || r.status >= 300 || !r.json) {
      throw new AwbHttpError(
        r.json?.error || `request failed (${r.status})`,
        r.json?.code || 'request_failed',
        r.status,
      );
    }
    return r.json;
  }

  async health(): Promise<{ status: string }> {
    const r = await nodeJson<{ status: string }>(joinUrl(this.serverUrl, '/health'));
    if (r.status < 200 || r.status >= 300 || !r.json) {
      throw new AwbHttpError(`health ${r.status}`, 'health', r.status);
    }
    return r.json;
  }

  async rpc<T>(
    method: string,
    params: Record<string, unknown> = {},
    opts: { timeoutMs?: number } = {},
  ): Promise<T> {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    return this.withNodeRefresh(async () => {
      const controller = new AbortController();
      // `nodeRequest` destroys the request on abort, so the resulting error is
      // indistinguishable from a plain transport failure. Remember that our own
      // deadline fired to map only that case to `rpc_timeout`.
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      try {
        const r = await nodeJson<{ result?: T; error?: string; code?: string }>(
          joinUrl(this.serverUrl, '/rpc'),
          {
            method: 'POST',
            headers: this.authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ method, params }),
            signal: controller.signal,
          },
        );
        if (!r.json || typeof r.json !== 'object') {
          throw new AwbHttpError(
            `invalid/empty json for ${method} (${r.status}): ${r.rawText.slice(0, 200)}`,
            'bad_response',
            r.status,
          );
        }
        if (r.status < 200 || r.status >= 300 || r.json.error) {
          throw new AwbHttpError(
            r.json.error || `rpc ${method} failed`,
            r.json.code || 'rpc_error',
            r.status,
          );
        }
        if (r.json.result === undefined || r.json.result === null) {
          throw new AwbHttpError(`rpc ${method} returned empty result`, 'empty_result', r.status);
        }
        return r.json.result as T;
      } catch (error) {
        if (timedOut) {
          throw new AwbHttpError(`rpc ${method} timed out after ${timeoutMs}ms`, 'rpc_timeout');
        }
        throw error;
      } finally {
        clearTimeout(timer);
      }
    });
  }

  whoami(): Promise<Record<string, unknown>> {
    return this.rpc('whoami');
  }

  /**
   * Multipart binary upload → POST /fs/upload.
   * Prefer this over base64 RPC for real files.
   */
  async fsUpload(
    workspace: string,
    path: string,
    body: Uint8Array | ArrayBuffer | Blob,
    filename?: string,
  ): Promise<{ path: string; size: number; written: boolean }> {
    return this.withNodeRefresh(async () => {
      const name = filename || path.split('/').pop() || 'upload.bin';
      const bytes =
        body instanceof ArrayBuffer
          ? new Uint8Array(body)
          : body instanceof Uint8Array
            ? body
            : new Uint8Array(await (body as Blob).arrayBuffer());

      // Manual multipart — avoid depending on global FormData/Blob fetch path.
      const boundary = `----awb${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
      const head = Buffer.from(
        [
          `--${boundary}`,
          `Content-Disposition: form-data; name="workspace"`,
          '',
          workspace,
          `--${boundary}`,
          `Content-Disposition: form-data; name="path"`,
          '',
          path,
          `--${boundary}`,
          `Content-Disposition: form-data; name="file"; filename="${name.replace(/"/g, '')}"`,
          'Content-Type: application/octet-stream',
          '',
          '',
        ].join('\r\n'),
        'utf8',
      );
      const mid = Buffer.from(bytes);
      const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
      const payload = Buffer.concat([head, mid, tail]);

      const r = await nodeJson<{
        result?: { path: string; size: number; written: boolean };
        error?: string;
        code?: string;
      }>(joinUrl(this.serverUrl, '/fs/upload'), {
        method: 'POST',
        headers: this.authHeaders({
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
        }),
        body: payload,
      });
      if (!r.json || typeof r.json !== 'object') {
        throw new AwbHttpError(`empty fs_upload body (${r.status})`, 'bad_response', r.status);
      }
      if (r.status < 200 || r.status >= 300 || r.json.error) {
        throw new AwbHttpError(
          r.json.error || 'fs_upload failed',
          r.json.code || 'rpc_error',
          r.status,
        );
      }
      if (!r.json.result) {
        throw new AwbHttpError('fs_upload returned empty result', 'empty_result', r.status);
      }
      return r.json.result;
    });
  }

  /** Base64 RPC write for small binary payloads. */
  fsWriteBytes(
    workspace: string,
    path: string,
    contentBase64: string,
  ): Promise<{ path: string; size: number; written: boolean }> {
    return this.rpc('fs_write_bytes', {
      workspace,
      path,
      content_base64: contentBase64,
    });
  }

  /**
   * Stream one file's bytes.
   *
   * `workspace` null = `path` is an absolute path outside any workspace but still
   * inside the operator's own personal root (chat-file fetch); the Server decides
   * whether it is in scope and answers `fs_path_escape` when it is not.
   */
  async fsDownload(workspace: string | null, path: string): Promise<Response> {
    return this.withNodeRefresh(async () => {
      const query = new URLSearchParams(workspace ? { workspace, path } : { path });
      const res = await nodeRequest(`${joinUrl(this.serverUrl, '/fs/download')}?${query}`, {
        headers: this.authHeaders(),
      });
      if (res.status < 200 || res.status >= 300) {
        let message = `fs_download failed (${res.status})`;
        let code = 'fs_download';
        try {
          const payload = JSON.parse(res.body.toString('utf8')) as {
            error?: string;
            code?: string;
          };
          message = payload.error || message;
          code = payload.code || code;
        } catch {
          // Non-JSON error response.
        }
        throw new AwbHttpError(message, code, res.status);
      }
      return new Response(new Uint8Array(res.body), {
        status: res.status,
        headers: {
          'Content-Type': String(res.headers['content-type'] || 'application/octet-stream'),
        },
      });
    });
  }
}

// silence unused if tree-shaken differently
void (null as unknown as JsonObject);

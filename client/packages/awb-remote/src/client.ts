import type {
  AwbClientOptions,
  ClientProfile,
  FsEntry,
  RpcResponse,
  Session,
  StreamEvent,
  Turn,
  TurnStartResult,
  Whoami,
  Workspace,
  WorkspaceExecResult,
} from './types.js';

export class AwbError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(message: string, code = 'awb_error', status = 0) {
    super(message);
    this.name = 'AwbError';
    this.code = code;
    this.status = status;
  }
}

/**
 * Thin HTTP client for Workbench Server.
 * Zero Electron deps — usable from main or node scripts.
 */
export class AwbClient {
  readonly serverUrl: string;
  readonly accessToken: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: AwbClientOptions) {
    this.serverUrl = opts.serverUrl.replace(/\/+$/, '');
    this.accessToken = opts.accessToken;
    this.fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
  }

  static fromProfile(profile: ClientProfile, fetchImpl?: typeof fetch): AwbClient {
    return new AwbClient({
      serverUrl: profile.server_url,
      accessToken: profile.access_token,
      fetch: fetchImpl,
    });
  }

  /**
   * 账号登录：POST /auth/login 用 账号+密码 换 access_token（产品主路径，替代连接包）。
   * 返回已带 token 的 AwbClient；`fromProfile` 仍保留给存量 profile / 自动化 token。
   */
  static async login(
    serverUrl: string,
    operator: string,
    password: string,
    fetchImpl?: typeof fetch,
  ): Promise<AwbClient> {
    const base = serverUrl.replace(/\/+$/, '');
    const fetchFn = fetchImpl ?? globalThis.fetch.bind(globalThis);
    const r = await fetchFn(`${base}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ operator, password }),
    });
    const body = (await r.json().catch(() => null)) as {
      access_token?: string;
      operator?: string;
      display_name?: string;
      error?: string;
      code?: string;
    } | null;
    if (!r.ok || !body?.access_token) {
      throw new AwbError(
        body?.error || `login failed (${r.status})`,
        body?.code || 'login_failed',
        r.status,
      );
    }
    const op = body.operator || operator;
    return new AwbClient({
      serverUrl: base,
      accessToken: body.access_token,
      fetch: fetchFn,
    });
  }

  /** 登出：吊销当前会话 token（幂等；服务端 401 也按成功处理）。 */
  async logout(): Promise<void> {
    const r = await this.fetchImpl(`${this.serverUrl}/auth/logout`, {
      method: 'POST',
      headers: this.authHeaders(true),
      body: JSON.stringify({}),
    });
    if (!r.ok && r.status !== 401) {
      throw new AwbError(`logout failed: ${r.status}`, 'logout_failed', r.status);
    }
  }

  private authHeaders(json = true): Record<string, string> {
    const h: Record<string, string> = {
      Authorization: `Bearer ${this.accessToken}`,
    };
    if (json) h['Content-Type'] = 'application/json';
    return h;
  }

  async health(): Promise<{ status: string; service?: string }> {
    const r = await this.fetchImpl(`${this.serverUrl}/health`);
    if (!r.ok) throw new AwbError(`health failed: ${r.status}`, 'health', r.status);
    return (await r.json()) as { status: string; service?: string };
  }

  async rpc<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    const r = await this.fetchImpl(`${this.serverUrl}/rpc`, {
      method: 'POST',
      headers: this.authHeaders(true),
      body: JSON.stringify({ method, params: params ?? {} }),
    });
    let body: RpcResponse<T>;
    try {
      body = (await r.json()) as RpcResponse<T>;
    } catch {
      throw new AwbError(`invalid json (${r.status})`, 'bad_response', r.status);
    }
    if (!r.ok || 'error' in body) {
      const err = body as { error?: string; code?: string };
      throw new AwbError(err.error || `rpc ${method} failed`, err.code || 'rpc_error', r.status);
    }
    return (body as { result: T }).result;
  }

  whoami(): Promise<Whoami> {
    return this.rpc<Whoami>('whoami');
  }

  workspaceList(): Promise<{ workspaces: Workspace[] }> {
    return this.rpc('workspace_list');
  }

  workspaceCreate(name: string): Promise<Workspace> {
    return this.rpc('workspace_create', { name });
  }

  /**
   * One-shot workspace shell for desktop /cmd.
   * Isolation matches interactive /term (no Claude/gateway creds).
   */
  workspaceExec(
    workspace: string,
    cmd: string,
    cwd = '',
  ): Promise<WorkspaceExecResult> {
    return this.rpc('workspace_exec', { workspace, cmd, cwd });
  }

  fsList(workspace: string, path = ''): Promise<{ path: string; entries: FsEntry[] }> {
    return this.rpc('fs_list', { workspace, path });
  }

  fsRead(workspace: string, path: string): Promise<{ path: string; content: string; size: number }> {
    return this.rpc('fs_read', { workspace, path });
  }

  fsWrite(workspace: string, path: string, content: string): Promise<{ path: string; written: boolean }> {
    return this.rpc('fs_write', { workspace, path, content });
  }

  /** Write base64-encoded bytes via RPC (≤50MiB server-side). */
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
   * Multipart upload to POST /fs/upload (binary-safe, preferred for files).
   * `body` is raw file bytes; `path` is workspace-relative destination.
   */
  async fsUpload(
    workspace: string,
    path: string,
    body: Uint8Array | ArrayBuffer | Blob,
    filename?: string,
  ): Promise<{ path: string; size: number; written: boolean }> {
    const form = new FormData();
    form.append('workspace', workspace);
    form.append('path', path);
    const name = filename || path.split('/').pop() || 'upload.bin';
    const blob =
      body instanceof Blob
        ? body
        : new Blob([body instanceof ArrayBuffer ? body : (body as BlobPart)]);
    form.append('file', blob, name);
    const r = await this.fetchImpl(`${this.serverUrl}/fs/upload`, {
      method: 'POST',
      headers: this.authHeaders(false),
      body: form,
    });
    let payload: {
      result?: { path: string; size: number; written: boolean };
      error?: string;
      code?: string;
    };
    try {
      payload = (await r.json()) as typeof payload;
    } catch {
      throw new AwbError(`invalid json (${r.status})`, 'bad_response', r.status);
    }
    if (!r.ok || payload.error) {
      throw new AwbError(
        payload.error || 'fs_upload failed',
        payload.code || 'rpc_error',
        r.status,
      );
    }
    return payload.result as { path: string; size: number; written: boolean };
  }

  sessionList(): Promise<{ sessions: Session[] }> {
    return this.rpc('session_list');
  }

  sessionCreate(workspace: string, title = ''): Promise<Session> {
    return this.rpc('session_create', { workspace, title });
  }

  sessionGet(sessionId: string): Promise<Session> {
    return this.rpc('session_get', { session_id: sessionId });
  }

  /**
   * LEGACY TurnRuntime session_compact. Product ring compact is desktop
   * claude-input (/compact on the live cc-mgr query).
   */
  sessionCompact(
    sessionId: string,
    opts?: { instructions?: string; model?: string; permission_mode?: string },
  ): Promise<{
    ok: boolean;
    noop: boolean;
    code: string;
    error?: string | null;
    output?: string;
    resume_id?: string | null;
    session_id?: string;
    turn_id?: string;
  }> {
    return this.rpc('session_compact', {
      session_id: sessionId,
      ...(opts?.instructions ? { instructions: opts.instructions } : {}),
      ...(opts?.model ? { model: opts.model } : {}),
      ...(opts?.permission_mode ? { permission_mode: opts.permission_mode } : {}),
    });
  }

  turnStart(sessionId: string, message: string): Promise<TurnStartResult> {
    return this.rpc('turn_start', { session_id: sessionId, message });
  }

  turnGet(turnId: string): Promise<Turn> {
    return this.rpc('turn_get', { turn_id: turnId });
  }

  turnInterrupt(turnId: string): Promise<{ turn_id: string; interrupt_signaled: boolean }> {
    return this.rpc('turn_interrupt', { turn_id: turnId });
  }

  approvalResolve(
    approvalId: string,
    decision: 'approve' | 'deny',
  ): Promise<Record<string, unknown>> {
    return this.rpc('approval_resolve', { approval_id: approvalId, decision });
  }

  /**
   * Poll turn until terminal status. For simple scripts; UI should use eventsStream.
   */
  async waitTurn(
    turnId: string,
    opts: { timeoutMs?: number; intervalMs?: number } = {},
  ): Promise<Turn> {
    const timeoutMs = opts.timeoutMs ?? 60_000;
    const intervalMs = opts.intervalMs ?? 100;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const t = await this.turnGet(turnId);
      if (t.status === 'done' || t.status === 'error' || t.status === 'interrupted') {
        return t;
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new AwbError(`turn ${turnId} timeout`, 'turn_timeout');
  }

  /**
   * SSE stream URL (EventSource-friendly with token query).
   */
  eventsUrl(sessionId: string): string {
    const u = new URL(`${this.serverUrl}/events`);
    u.searchParams.set('session_id', sessionId);
    u.searchParams.set('token', this.accessToken);
    return u.toString();
  }

  /**
   * Consume SSE via fetch (Node 18+ / Electron). Yields StreamEvent.
   */
  async *eventsStream(
    sessionId: string,
    signal?: AbortSignal,
  ): AsyncGenerator<StreamEvent, void, unknown> {
    const r = await this.fetchImpl(
      `${this.serverUrl}/stream?session_id=${encodeURIComponent(sessionId)}`,
      {
        headers: { Authorization: `Bearer ${this.accessToken}`, Accept: 'text/event-stream' },
        signal,
      },
    );
    if (!r.ok || !r.body) {
      throw new AwbError(`stream failed: ${r.status}`, 'stream_error', r.status);
    }
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLine = chunk
            .split('\n')
            .find((l) => l.startsWith('data: '));
          if (!dataLine) continue;
          const raw = dataLine.slice(6).trim();
          if (!raw || raw === '{}') continue;
          try {
            yield JSON.parse(raw) as StreamEvent;
          } catch {
            // ignore malformed
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  }
}

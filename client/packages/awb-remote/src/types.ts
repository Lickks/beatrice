/** AWB Server protocol types (Phase 1–2). */

export interface ClientProfile {
  server_url: string;
  access_token: string;
  operator: string;
  display_name: string;
}

export interface RpcSuccess<T> {
  result: T;
}

export interface RpcFailure {
  error: string;
  code?: string;
}

export type RpcResponse<T> = RpcSuccess<T> | RpcFailure;

export interface WhoamiOperator {
  kind: 'operator';
  operator_id: string;
  name: string;
  display_name: string;
  personal_root: string;
}

export interface WhoamiAdmin {
  kind: 'admin';
  role: 'admin';
}

export type Whoami = WhoamiOperator | WhoamiAdmin;

export interface Workspace {
  id: string;
  name: string;
  path: string;
  created_at: string;
}

/** Desktop /cmd card payload from Server workspace_exec. */
export interface WorkspaceExecResult {
  cmdLine: string;
  cwd: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  elapsedMs: number;
  timedOut: boolean;
  spawnError?: string;
}

export interface FsEntry {
  name: string;
  type: 'file' | 'dir' | 'link';
  size: number;
  mtime: number;
}

export interface Session {
  id: string;
  operator_id: string;
  workspace_id: string;
  workspace_name?: string;
  workspace_path?: string;
  title: string;
  engine: string;
  resume_id: string | null;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface TurnStartResult {
  turn_id: string;
  session_id: string;
  status: string;
  created_at: string;
}

export interface Turn {
  id: string;
  session_id: string;
  operator_id: string;
  status: string;
  input_text: string;
  output_text: string;
  error: string | null;
  created_at: string;
  finished_at: string | null;
}

export interface StreamEvent {
  type: string;
  session_id: string;
  turn_id?: string | null;
  data: Record<string, unknown>;
  ts: number;
}

export interface AwbClientOptions {
  serverUrl: string;
  accessToken: string;
  /** Optional fetch impl (tests / Electron net). Default global fetch. */
  fetch?: typeof fetch;
}

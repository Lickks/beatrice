/**
 * protocol — NDJSON JSON-RPC for the remote file-service daemon.
 *
 * Transport is an SSH exec channel: the client writes one request per line to
 * stdin, the daemon writes responses/events to stdout, stderr is logs only.
 * The daemon dies with the channel (stdin EOF). No workdir/relPath — every
 * path is absolute on the remote filesystem.
 *
 * Schema versions must match exactly. A mismatch means the caller should
 * re-push the bundle and reconnect; there is no negotiation.
 */

/** Protocol compatibility. Bump when any request/response shape changes. */
export const FILE_SERVICE_SCHEMA_VERSION = 1;

/** Human-readable bundle version; also the remote directory name (fs-safe). */
export const FILE_SERVICE_BUNDLE_VERSION = '0.1.0';

export type FsRpcErrorCode =
  | 'BINARY_FILE'
  | 'SCHEMA_MISMATCH'
  | 'BAD_REQUEST'
  | 'RG_UNAVAILABLE'
  | 'UNKNOWN_METHOD'
  | 'OPERATION_FAILED';

export const FS_RPC_ERROR_CODES: readonly FsRpcErrorCode[] = [
  'BINARY_FILE',
  'SCHEMA_MISMATCH',
  'BAD_REQUEST',
  'RG_UNAVAILABLE',
  'UNKNOWN_METHOD',
  'OPERATION_FAILED',
];

export interface FsRpcRequest {
  id: number;
  method: string;
  params?: unknown;
}

export type FsRpcResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: { code: FsRpcErrorCode; message: string } };

export interface FsRpcEvent {
  event: string;
  data: unknown;
}

export function isFsRpcResponse(v: unknown): v is FsRpcResponse {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { id?: unknown }).id === 'number' &&
    typeof (v as { ok?: unknown }).ok === 'boolean'
  );
}

export function isFsRpcEvent(v: unknown): v is FsRpcEvent {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { event?: unknown }).event === 'string'
  );
}

export function isFsRpcRequest(v: unknown): v is FsRpcRequest {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { id?: unknown }).id === 'number' &&
    typeof (v as { method?: unknown }).method === 'string'
  );
}

export type RemoteEntryType = 'file' | 'dir' | 'link';

export interface FsRpcMethods {
  handshake: {
    params: { clientSchemaVersion: number };
    result: {
      schemaVersion: number;
      bundleVersion: string;
      pid: number;
      platform: string;
      rgAvailable: boolean;
    };
  };
  listDir: {
    params: { path: string };
    result: {
      path: string;
      entries: Array<{ name: string; type: RemoteEntryType; size: number; mtime: number }>;
    };
  };
  readFile: {
    params: { path: string; maxBytes?: number; offset?: number; limit?: number };
    result: {
      path: string;
      content: string;
      size: number;
      mtime: number;
      truncated: boolean;
      startLine?: number;
      totalLines?: number;
    };
  };
  stat: {
    params: { path: string };
    result: { path: string; type: RemoteEntryType; size: number; mtime: number };
  };
  writeFile: {
    params: {
      path: string;
      content: string;
      checkConflict?: boolean;
      expectedMtime?: number;
      expectedSize?: number;
    };
    result:
      | { conflict: false; path: string; bytes: number; mtime: number; size: number }
      | { conflict: true; reason: 'exists-unseen' | 'changed'; current: { mtime: number; size: number } };
  };
  grep: {
    params: {
      path: string;
      pattern: string;
      maxMatches?: number;
      outputMode?: 'content' | 'files_with_matches' | 'count';
      before?: number;
      after?: number;
      caseInsensitive?: boolean;
      fixedStrings?: boolean;
      glob?: string;
    };
    result: {
      matches: string[];
      truncated: boolean;
      tool: 'rg' | 'grep';
      outputMode: 'content' | 'files_with_matches' | 'count';
    };
  };
  /** Reserved — daemon replies UNKNOWN_METHOD. */
  watchStart: { params: { path: string }; result: { ok: true } };
  watchStop: { params: { path: string }; result: { ok: true } };
  searchStart: { params: { path: string; query: string }; result: { searchId: string } };
  searchCancel: { params: { searchId: string }; result: { ok: true } };
}

export type FsRpcMethodName = keyof FsRpcMethods;

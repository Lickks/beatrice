/**
 * protocol — the wire format between the Server and the per-operator SSH
 * helper daemon.
 *
 * NDJSON over a unix socket: one JSON object per line, each carrying an `id`
 * the caller picks. Replies are matched by `id` and may come back out of
 * order — the daemon runs requests concurrently so a slow directory listing
 * never blocks a keystroke.
 */

/** Operations the daemon answers. Kept explicit so unknown ops fail loudly. */
export type DaemonOp =
  /** Liveness probe; returns the daemon's version and pool size. */
  | 'ping'
  /** One-shot credential + reachability check for a (possibly unsaved) host. */
  | 'probe'
  /** Run one command on a pooled connection. */
  | 'exec'
  /** One directory, one round trip (file tree lazy expand). */
  | 'fs_list'
  /** A whole subtree in one round trip (`@` palette / search). */
  | 'fs_tree'
  | 'fs_stat'
  | 'fs_read'
  | 'fs_write'
  /** Content search, using the remote's ripgrep when present. */
  | 'fs_grep'
  /** Drop a host's pooled connection (after its credentials changed). */
  | 'release';

export interface DaemonRequest {
  id: number | string;
  op: DaemonOp;
  args?: Record<string, unknown>;
}

export type DaemonResponse =
  | { id: number | string; ok: true; data: unknown }
  | { id: number | string; ok: false; code: string; message: string };

/** Encode one response as a single NDJSON line. */
export function encodeResponse(res: DaemonResponse): string {
  return `${JSON.stringify(res)}\n`;
}

/**
 * Split a growing buffer into complete NDJSON lines, returning the parsed
 * values plus whatever trailing partial line is left over.
 */
export function takeLines(buffer: string): { lines: string[]; rest: string } {
  const parts = buffer.split('\n');
  const rest = parts.pop() ?? '';
  return { lines: parts.filter((l) => l.trim().length > 0), rest };
}

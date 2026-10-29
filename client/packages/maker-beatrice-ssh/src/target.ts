/**
 * target — the session's default SSH host and working directory.
 *
 * Without this, every prompt has to re-state which machine and which directory
 * to work in. The desktop binds a session to a target once; the tools then
 * default to it, and an explicit `host` argument still wins.
 *
 * The file is written by the Server (see rpc.ssh_target_set) into the
 * operator's own state tree, and read here on every call rather than cached:
 * the user can retarget mid-session from the UI, and a cached value would keep
 * sending commands to the previous machine.
 *
 * Layout (mirrors sshhelper.py's socket, one directory over):
 *   <operator root>/state/ssh/targets/<sessionId>.json
 *   { "host": "web-1", "cwd": "/srv/app", "allowedHosts": ["web-1", "db-2"] }
 *
 * `allowedHosts` (optional) is the goal's SSH allowlist set by the Server: when
 * present, every tool refuses hosts outside it (empty list = none allowed). The
 * file may carry only this field, without `host`.
 */

import fs from 'node:fs';
import path from 'node:path';

export interface SshSessionTarget {
  /** Configured host id (or hostname) this session defaults to. */
  host: string;
  /** Absolute remote directory commands should start in. */
  cwd?: string;
}

/** `<home>/../state/ssh/targets/<sessionId>.json` */
export function targetFilePath(home: string, sessionId: string): string {
  return path.resolve(home, '..', 'state', 'ssh', 'targets', `${sessionId}.json`);
}

/**
 * Read the session's bound target, or null when the session has none (the
 * common case: a session that never touches SSH).
 */
export function readSessionTarget(home: string, sessionId: string | null): SshSessionTarget | null {
  if (!sessionId) return null;
  let raw: string;
  try {
    raw = fs.readFileSync(targetFilePath(home, sessionId), 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<SshSessionTarget> | null;
    const host = String(parsed?.host ?? '').trim();
    if (!host) return null;
    const cwd = String(parsed?.cwd ?? '').trim();
    return cwd ? { host, cwd } : { host };
  } catch {
    return null;
  }
}

/** The goal's SSH allowlist for this session, or null when none applies (every host allowed). */
export function readAllowedHosts(home: string, sessionId: string | null): string[] | null {
  if (!sessionId) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(targetFilePath(home, sessionId), 'utf8')) as {
      allowedHosts?: unknown;
    } | null;
    if (!Array.isArray(parsed?.allowedHosts)) return null;
    return parsed.allowedHosts.map((h) => String(h).trim()).filter(Boolean);
  } catch {
    return null;
  }
}

/** Single-quote a path for POSIX shells, so spaces and quotes stay literal. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Prefix a command with `cd <dir> &&` when a working directory applies. */
export function withWorkingDir(command: string, cwd: string | undefined): string {
  if (!cwd) return command;
  return `cd ${shellQuote(cwd)} && ${command}`;
}

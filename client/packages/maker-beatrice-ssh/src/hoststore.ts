/**
 * hoststore — read the per-operator SSH inventory and secrets from
 * $HOME/.ssh/. The MCP process runs as the operator child (HOME pointed at
 * the operator's home), so this naturally scopes reads to the current
 * operator only. Never reads a global shared inventory.
 *
 * Layout (written by the Server ssh_host_* RPC, not by this bundle):
 *   $HOME/.ssh/hosts.json   — [{ id, host, port, user, auth }]
 *     auth: 'key' | 'password'
 *   $HOME/.ssh/keys/<id>    — secret for host <id> (600): private key OR password
 *   $HOME/.ssh/known_hosts  — TOFU host-key fingerprints (JSON)
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type SshAuth = 'key' | 'password';

export interface HostEntry {
  /** Stable unique id (also the keys/<id> filename). */
  id: string;
  /** SSH hostname / IP. */
  host: string;
  port: number;
  user: string;
  /** Auth method. */
  auth: SshAuth;
  /**
   * `$SHELL` as the account reported it, captured once during "test
   * connection" (daemon/server.ts's `probe` op) and persisted by the Server.
   * Lets CommandShell skip its own runtime probe when opening the persistent
   * shell. Optional — missing on hosts added before this existed — and
   * disposable: CommandShell drops it for the rest of that connection if it
   * ever turns out wrong (the account's shell changed since the last test),
   * falling back to a live probe. Re-running "test connection" refreshes it.
   */
  loginShell?: string;
}

export function sshBaseDir(home?: string): string {
  return path.join(home ?? os.homedir(), '.ssh');
}

export function readHosts(home?: string): HostEntry[] {
  const base = sshBaseDir(home);
  const file = path.join(base, 'hosts.json');
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as HostEntry[]) : [];
  } catch {
    return [];
  }
}

function secretFilename(hostId: string): string {
  return `id-${createHash('sha1').update(hostId, 'utf8').digest('hex').slice(0, 16)}`;
}

/** Read the secret (private key or password) for a host entry. */
export function readSecret(entry: HostEntry, home?: string): string | null {
  const base = sshBaseDir(home);
  const hashed = path.join(base, 'keys', secretFilename(entry.id));
  const legacy = path.join(base, 'keys', entry.id);
  try {
    return fs.readFileSync(hashed, 'utf8');
  } catch {
    try {
      return fs.readFileSync(legacy, 'utf8');
    } catch {
      return null;
    }
  }
}

/** TOFU host-key store persisted at $HOME/.ssh/known_hosts.json. */
export function readKnownHosts(home?: string): Record<string, string> {
  const file = path.join(sshBaseDir(home), 'known_hosts.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export function writeKnownHost(
  home: string | undefined,
  host: string,
  fingerprint: string,
): void {
  const file = path.join(sshBaseDir(home), 'known_hosts.json');
  const all = readKnownHosts(home);
  all[host] = fingerprint;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(all, null, 2), { mode: 0o600 });
}

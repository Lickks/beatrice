/**
 * hoststore — read the per-operator SSH inventory and private keys from
 * $HOME/.ssh/. The MCP process runs as the operator child (HOME pointed at
 * the operator's home), so this naturally scopes reads to the current
 * operator only. Never reads a global shared inventory.
 *
 * Layout (written by the Server ssh_host_* RPC, not by this bundle):
 *   $HOME/.ssh/hosts.json   — [{ id, name, host, port, user, key }]
 *   $HOME/.ssh/keys/<id>    — private key file for host <id> (600)
 *   $HOME/.ssh/known_hosts  — optional TOFU host-key fingerprints (JSON)
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface HostEntry {
  /** Stable unique id (also the keys/<id> filename). */
  id: string;
  /** Human label shown in list_tools. */
  name: string;
  /** SSH hostname / IP. */
  host: string;
  port: number;
  user: string;
  /** Private-key filename under keys/ (not the key content). */
  key: string;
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

/** Read the private key for a host entry (host.key is the filename). */
export function readPrivateKey(entry: HostEntry, home?: string): Buffer | string | null {
  const base = sshBaseDir(home);
  const keyFile = path.join(base, 'keys', entry.key);
  try {
    return fs.readFileSync(keyFile, 'utf8');
  } catch {
    return null;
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

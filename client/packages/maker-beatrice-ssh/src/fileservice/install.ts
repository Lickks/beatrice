/**
 * Remote file-service install: probe the host, optionally drop a Node binary
 * into ~/.beatrice-fs/node-<ver>/, and upload file-service.mjs into a
 * per-bundle-version directory. Never overwrites an existing bundle, never
 * starts the daemon.
 */

import { readFile } from 'node:fs/promises';

import type { HostEntry } from '../hoststore.js';
import { shellQuote } from '../target.js';

export const BEATRICE_FS_ROOT = '$HOME/.beatrice-fs';
export const MIN_NODE_MAJOR = 20;

const MIN_DISK_FREE_KB = 64 * 1024;
const PROBE_TIMEOUT_MS = 15_000;
const UPLOAD_TIMEOUT_MS = 60_000;

export type InstallErrorCode =
  | 'ARCH_UNSUPPORTED'
  | 'HOME_NOT_WRITABLE'
  | 'NOEXEC'
  | 'DISK_FULL'
  | 'NODE_INSTALL_FAILED'
  | 'BUNDLE_START_FAILED';

export class FileServiceInstallError extends Error {
  readonly code: InstallErrorCode;
  constructor(code: InstallErrorCode, message: string) {
    super(message);
    this.name = 'FileServiceInstallError';
    this.code = code;
  }
}

export interface ProbeResult {
  home: string;
  nodeBin: string | null;
  nodeVersion: string | null;
  arch: string;
  libc: 'gnu' | 'musl' | 'unknown';
  fsRoot: string;
  bundlePath: string;
  bundlePresent: boolean;
  homeWritable: boolean;
  noexec: boolean;
  diskFreeKb: number | null;
}

export interface InstalledInfo {
  home: string;
  nodeBin: string;
  bundlePath: string;
  bundleVersion: string;
  pidfilePath: string;
  uploaded: boolean;
}

export interface FileServiceExecPool {
  exec(
    host: HostEntry,
    command: string,
    opts?: { input?: string | Buffer; timeoutMs?: number },
  ): Promise<{ stdout: string; stderr: string; exitCode: number | null }>;
}

export function layoutFor(
  home: string,
  bundleVersion: string,
  nodeVersion?: string,
): {
  fsRoot: string;
  versionDir: string;
  bundlePath: string;
  pidfilePath: string;
  nodeDir: string;
} {
  const fsRoot = posixJoin(stripTrailingSlash(home), '.beatrice-fs');
  const versionDir = posixJoin(fsRoot, bundleVersion);
  return {
    fsRoot,
    versionDir,
    bundlePath: posixJoin(versionDir, 'file-service.mjs'),
    pidfilePath: posixJoin(versionDir, 'file-service.pid'),
    nodeDir: posixJoin(fsRoot, `node-${nodeVersion ?? ''}`),
  };
}

export function buildUploadScript(remotePath: string): string {
  return buildUploadScriptWithMode(remotePath, '644');
}

function buildUploadScriptWithMode(remotePath: string, mode: '644' | '755'): string {
  return [
    `REMOTE_PATH=${shellQuote(remotePath)}`,
    `case "$REMOTE_PATH" in`,
    `  '$HOME'/*) REMOTE_PATH="$HOME/\${REMOTE_PATH#\\$HOME/}" ;;`,
    `esac`,
    `mkdir -p "$(dirname "$REMOTE_PATH")" && cat > "$REMOTE_PATH" && chmod ${mode} "$REMOTE_PATH"`,
  ].join('\n');
}

export function buildProbeScript(bundleVersion: string): string {
  return `#!/usr/bin/env bash
set -u
BUNDLE_VERSION=${shellQuote(bundleVersion)}
MIN_MAJOR=${MIN_NODE_MAJOR}
HOME_DIR="\${HOME:-}"
printf 'HOME %s\\n' "\$HOME_DIR"

FS_ROOT="\$HOME_DIR/.beatrice-fs"
FS_BIN="\$FS_ROOT/\$BUNDLE_VERSION/file-service.mjs"
printf 'FS_ROOT %s\\n' "\$FS_ROOT"
printf 'FS_BIN %s\\n' "\$FS_BIN"
if [ -f "\$FS_BIN" ]; then
  printf 'FS_PRESENT 1\\n'
else
  printf 'FS_PRESENT 0\\n'
fi

ARCH="\$(uname -m 2>/dev/null || true)"
printf 'ARCH %s\\n' "\$ARCH"

LIBC=unknown
if command -v ldd >/dev/null 2>&1; then
  LDD_OUT="\$(ldd --version 2>&1 || true)"
  case "\$LDD_OUT" in
    *musl*|*MUSL*) LIBC=musl ;;
    *) LIBC=gnu ;;
  esac
fi
printf 'LIBC %s\\n' "\$LIBC"

node_version_of() {
  "\$1" -p 'process.versions.node' 2>/dev/null || true
}

node_usable() {
  local bin="\$1"
  local ver major
  [ -n "\$bin" ] && [ -x "\$bin" ] || return 1
  ver="\$(node_version_of "\$bin")"
  [ -n "\$ver" ] || return 1
  major="\${ver%%.*}"
  major="\${major#v}"
  [ "\$major" -ge "\$MIN_MAJOR" ] 2>/dev/null
}

NODE_BIN=""
NODE_VERSION=""
PATH_NODE="\$(command -v node 2>/dev/null || true)"
if node_usable "\$PATH_NODE"; then
  NODE_BIN="\$PATH_NODE"
  NODE_VERSION="\$(node_version_of "\$PATH_NODE")"
else
  for cand in "\$FS_ROOT"/node-*/bin/node; do
    if node_usable "\$cand"; then
      NODE_BIN="\$cand"
      NODE_VERSION="\$(node_version_of "\$cand")"
      break
    fi
  done
fi

if [ -n "\$NODE_BIN" ]; then
  printf 'NODE_BIN %s\\n' "\$NODE_BIN"
  printf 'NODE_VERSION %s\\n' "\$NODE_VERSION"
else
  printf 'NODE_MISSING\\n'
fi

HOME_WRITABLE=0
WTEST="\$HOME_DIR/.beatrice-fs-wtest-\$\$"
if [ -n "\$HOME_DIR" ] && ( : > "\$WTEST" ) 2>/dev/null; then
  HOME_WRITABLE=1
  rm -f "\$WTEST"
fi
printf 'HOME_WRITABLE %s\\n' "\$HOME_WRITABLE"

NOEXEC=1
NTEST="\$HOME_DIR/.beatrice-fs-ntest-\$\$"
if printf '#!/bin/sh\\nexit 0\\n' > "\$NTEST" 2>/dev/null; then
  chmod +x "\$NTEST" 2>/dev/null || true
  if "\$NTEST" >/dev/null 2>&1; then
    NOEXEC=0
  fi
  rm -f "\$NTEST"
fi
printf 'NOEXEC %s\\n' "\$NOEXEC"

DISK_FREE=""
if [ -n "\$HOME_DIR" ]; then
  DISK_FREE="\$(df -Pk "\$HOME_DIR" 2>/dev/null | awk 'NR==2 { print \$4 }' || true)"
fi
printf 'DISK_FREE %s\\n' "\$DISK_FREE"
exit 0
`;
}

export function parseProbeOutput(stdout: string): ProbeResult {
  const lines = stdout.split(/\r?\n/);
  const get = (prefix: string): string | null => {
    for (const line of lines) {
      if (line.startsWith(prefix + ' ')) return line.slice(prefix.length + 1).trim();
      if (line === prefix) return '';
    }
    return null;
  };

  const home = get('HOME') ?? '';
  const fsRoot = get('FS_ROOT') ?? (home ? posixJoin(home, '.beatrice-fs') : '');
  const bundlePath = get('FS_BIN') ?? (fsRoot ? posixJoin(fsRoot, 'file-service.mjs') : '');
  const nodeMissing = lines.some((line) => line === 'NODE_MISSING');
  const nodeBinRaw = get('NODE_BIN');
  const nodeBin = nodeMissing || !nodeBinRaw ? null : nodeBinRaw;
  const nodeVersionRaw = get('NODE_VERSION');
  const nodeVersion = nodeBin ? (nodeVersionRaw || null) : null;

  const libcRaw = get('LIBC');
  const libc: ProbeResult['libc'] =
    libcRaw === 'musl' || libcRaw === 'gnu' || libcRaw === 'unknown' ? libcRaw : 'unknown';

  const diskRaw = get('DISK_FREE');
  let diskFreeKb: number | null = null;
  if (diskRaw) {
    const n = Number.parseInt(diskRaw, 10);
    if (Number.isFinite(n)) diskFreeKb = n;
  }

  return {
    home,
    nodeBin,
    nodeVersion,
    arch: get('ARCH') ?? '',
    libc,
    fsRoot,
    bundlePath,
    bundlePresent: get('FS_PRESENT') === '1',
    homeWritable: get('HOME_WRITABLE') === '1',
    noexec: get('NOEXEC') === '1',
    diskFreeKb,
  };
}

export async function probeFileService(
  pool: FileServiceExecPool,
  host: HostEntry,
  bundleVersion: string,
): Promise<ProbeResult> {
  const result = await pool.exec(host, 'bash -l -s', {
    input: buildProbeScript(bundleVersion),
    timeoutMs: PROBE_TIMEOUT_MS,
  });
  return parseProbeOutput(result.stdout);
}

export async function ensureInstalled(
  pool: FileServiceExecPool,
  host: HostEntry,
  opts: {
    bundleVersion: string;
    bundleBytes: Buffer;
    supplyNode?: (arch: string, libc: string) => Promise<Buffer>;
  },
): Promise<InstalledInfo> {
  const probe = await probeFileService(pool, host, opts.bundleVersion);
  if (!probe.homeWritable) {
    throw new FileServiceInstallError(
      'HOME_NOT_WRITABLE',
      `remote home is not writable: ${probe.home || '(empty)'}`,
    );
  }
  if (probe.noexec) {
    throw new FileServiceInstallError('NOEXEC', `remote home does not allow exec: ${probe.home}`);
  }

  const needNode = !probe.nodeBin;
  const needBundle = !probe.bundlePresent;
  if (
    (needNode || needBundle) &&
    probe.diskFreeKb !== null &&
    probe.diskFreeKb < MIN_DISK_FREE_KB
  ) {
    throw new FileServiceInstallError(
      'DISK_FULL',
      `remote disk free ${probe.diskFreeKb}KB is below ${MIN_DISK_FREE_KB}KB`,
    );
  }

  if (needNode) {
    const arch = normalizeArch(probe.arch);
    if (!arch) {
      throw new FileServiceInstallError(
        'ARCH_UNSUPPORTED',
        `unsupported remote arch: ${probe.arch || '(empty)'}`,
      );
    }
    let bytes: Buffer;
    try {
      bytes = opts.supplyNode
        ? await opts.supplyNode(arch, probe.libc)
        : await defaultSupplyNode(arch, probe.libc);
    } catch (err) {
      if (err instanceof FileServiceInstallError) throw err;
      throw new FileServiceInstallError(
        'NODE_INSTALL_FAILED',
        `failed to obtain node for ${arch}/${probe.libc}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const nodeDir = layoutFor(probe.home, opts.bundleVersion, process.versions.node).nodeDir;
    const nodeBinPath = posixJoin(nodeDir, 'bin', 'node');
    try {
      await uploadBytes(pool, host, nodeBinPath, bytes, '755');
    } catch (err) {
      if (err instanceof FileServiceInstallError) throw err;
      throw new FileServiceInstallError(
        'NODE_INSTALL_FAILED',
        `node upload failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  let uploaded = false;
  if (needBundle) {
    const bundlePath = probe.bundlePath || layoutFor(probe.home, opts.bundleVersion).bundlePath;
    try {
      await uploadBytes(pool, host, bundlePath, opts.bundleBytes, '644');
      uploaded = true;
    } catch (err) {
      if (err instanceof FileServiceInstallError) {
        throw err.code === 'NODE_INSTALL_FAILED'
          ? new FileServiceInstallError('BUNDLE_START_FAILED', err.message)
          : err;
      }
      throw new FileServiceInstallError(
        'BUNDLE_START_FAILED',
        `bundle upload failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const finalProbe =
    needNode || needBundle ? await probeFileService(pool, host, opts.bundleVersion) : probe;
  if (!finalProbe.nodeBin) {
    throw new FileServiceInstallError('NODE_INSTALL_FAILED', 'node missing after install');
  }
  if (!finalProbe.bundlePresent) {
    throw new FileServiceInstallError('BUNDLE_START_FAILED', 'bundle missing after upload');
  }

  const layout = layoutFor(finalProbe.home, opts.bundleVersion, finalProbe.nodeVersion ?? undefined);
  return {
    home: finalProbe.home,
    nodeBin: finalProbe.nodeBin,
    bundlePath: finalProbe.bundlePath || layout.bundlePath,
    bundleVersion: opts.bundleVersion,
    pidfilePath: layout.pidfilePath,
    uploaded,
  };
}

async function defaultSupplyNode(arch: string, libc: string): Promise<Buffer> {
  const localArch = normalizeArch(process.arch) ?? process.arch;
  if (process.platform !== 'linux' || localArch !== arch) {
    throw new FileServiceInstallError(
      'ARCH_UNSUPPORTED',
      `cannot supply node for arch=${arch} libc=${libc} from ${process.platform}/${process.arch}`,
    );
  }
  try {
    return await readFile(process.execPath);
  } catch (err) {
    throw new FileServiceInstallError(
      'NODE_INSTALL_FAILED',
      `failed to read local node binary: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function uploadBytes(
  pool: FileServiceExecPool,
  host: HostEntry,
  remotePath: string,
  bytes: Buffer,
  mode: '644' | '755',
): Promise<void> {
  const script = buildUploadScriptWithMode(remotePath, mode);
  const result = await pool.exec(host, `bash -c ${shellQuote(script)}`, {
    input: bytes,
    timeoutMs: UPLOAD_TIMEOUT_MS,
  });
  if (result.exitCode !== 0) {
    const code: InstallErrorCode = remotePath.endsWith('file-service.mjs')
      ? 'BUNDLE_START_FAILED'
      : 'NODE_INSTALL_FAILED';
    throw new FileServiceInstallError(
      code,
      `upload failed: remote bash exit=${result.exitCode}: ${(result.stderr ?? '').trim().slice(0, 200) || '(no stderr)'}`,
    );
  }
}

function normalizeArch(unameM: string): 'x64' | 'arm64' | null {
  const a = unameM.trim().toLowerCase();
  if (a === 'x86_64' || a === 'amd64' || a === 'x64') return 'x64';
  if (a === 'aarch64' || a === 'arm64') return 'arm64';
  return null;
}

function stripTrailingSlash(p: string): string {
  return p.replace(/\/+$/, '');
}

function posixJoin(...parts: string[]): string {
  if (parts.length === 0) return '';
  const head = stripTrailingSlash(parts[0] ?? '');
  const rest = parts.slice(1).map((p) => p.replace(/^\/+|\/+$/g, ''));
  return [head, ...rest].filter((p) => p.length > 0).join('/');
}

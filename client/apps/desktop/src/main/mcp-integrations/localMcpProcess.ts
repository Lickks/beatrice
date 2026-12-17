// Copyright 2026 Lixiang Zhuo and the Beatrice contributors
// SPDX-License-Identifier: Apache-2.0
import { execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import spawn from 'cross-spawn';

import { createLogger } from '../logger.js';

const log = createLogger('mcp/local-process');
const pendingTerminations = new Set<Promise<void>>();

/** Windows .cmd launchers (npx, pnpm) keep the MCP server below the shell PID. */
async function terminateWindowsMcpTree(pid: number | null | undefined): Promise<void> {
  if (process.platform !== 'win32' || !pid) return;
  const taskkill = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
  const termination = new Promise<void>((resolve) => {
    execFile(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5_000 }, (error) => {
      if (error) {
        try {
          process.kill(pid, 0);
          log.warn('local MCP process-tree termination failed', { code: error.code });
        } catch {
          // The launcher already exited.
        }
      }
      resolve();
    });
  });
  pendingTerminations.add(termination);
  try {
    await termination;
  } finally {
    pendingTerminations.delete(termination);
  }
}

export function spawnLocalMcpProcess(command: string, args: string[], env: NodeJS.ProcessEnv) {
  // Unix child processes need their own group so closing an MCP also reaches
  // the helpers launched below a shell, package runner or similar wrapper.
  const windows = process.platform === 'win32';
  const child = spawn(command, args, {
    env,
    detached: !windows,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  }) as ChildProcessWithoutNullStreams;
  let termination: Promise<void> | undefined;
  async function terminateTree(): Promise<void> {
    if (!child.pid) return;
    if (windows) {
      if (child.exitCode !== null || child.signalCode !== null) return;
      await terminateWindowsMcpTree(child.pid);
      if (child.exitCode === null && child.signalCode === null) child.kill();
      return;
    }
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        log.warn('local MCP process-group termination failed', { code: (error as NodeJS.ErrnoException).code });
        if (child.exitCode === null && child.signalCode === null) child.kill();
      }
    }
  }
  const terminate = () => (termination ??= terminateTree());
  // The group may outlive its leader even after the launcher exits on its own.
  if (!windows) child.once('exit', () => { void terminate().catch(() => {}); });
  return { child, terminate };
}

export async function waitForWindowsMcpTrees(): Promise<void> {
  await Promise.allSettled(pendingTerminations);
}

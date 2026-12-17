// Copyright 2026 Lixiang Zhuo and the Beatrice contributors
// SPDX-License-Identifier: Apache-2.0
import { execFile } from 'node:child_process';
import path from 'node:path';

import { createLogger } from '../logger.js';

const log = createLogger('mcp/local-process');
const pendingTerminations = new Set<Promise<void>>();

/** Windows .cmd launchers (npx, pnpm) keep the MCP server below the shell PID. */
export async function terminateWindowsMcpTree(pid: number | null | undefined): Promise<void> {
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

export async function waitForWindowsMcpTrees(): Promise<void> {
  await Promise.allSettled(pendingTerminations);
}

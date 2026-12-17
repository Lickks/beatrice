// Copyright 2026 Lixiang Zhuo and the Beatrice contributors
// SPDX-License-Identifier: Apache-2.0
import { once } from 'node:events';
import { createConnection } from 'node:net';

import { describe, expect, it, vi } from 'vitest';

vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: vi.fn() }) }));

import { spawnLocalMcpProcess } from '../localMcpProcess.js';

const LEAF = `
const server = require('node:net').createServer(socket => socket.end());
server.listen(0, '127.0.0.1', () => console.log(server.address().port));
`;
const LAUNCHER = `
require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(LEAF)}], { stdio: 'inherit' });
process.stdin.once('data', () => process.exit(0));
`;

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host: '127.0.0.1' });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

describe('local MCP process ownership', () => {
  // Unix process groups survive the launcher. On Windows taskkill walks the live launcher tree.
  const launcherExitCases = process.platform === 'win32' ? [false] : [false, true];
  it.each(launcherExitCases)('closes a real descendant listener (launcher exits first: %s)', async (launcherExits) => {
    const { child, terminate } = spawnLocalMcpProcess(process.execPath, ['-e', LAUNCHER], process.env);
    try {
      const [output] = await once(child.stdout, 'data');
      const port = Number(String(output).trim());
      await expect(canConnect(port)).resolves.toBe(true);
      if (launcherExits) child.stdin.write('exit');
      else await terminate();
      await expect.poll(() => canConnect(port)).toBe(false);
    } finally {
      await terminate();
    }
  });
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { resolveBunInstallInvocation } from '../ensure-deps.mjs';

test('runs bun directly with the win32-x64 install target and frozen lockfile', () => {
  // bun 是单一原生可执行文件，没有包管理器入口形态分支；install 一律补上
  // --frozen-lockfile 与 win32-x64 安装目标（bun 无 supportedArchitectures 配置项）。
  const bunPath = '/Users/dev/.bun/bin/bun';
  assert.deepEqual(
    resolveBunInstallInvocation([], { npm_execpath: bunPath }, () => true, { platform: 'darwin' }),
    {
      command: bunPath,
      args: [
        'install',
        '--os=win32',
        '--cpu=x64',
        '--frozen-lockfile',
      ],
      shell: false,
      displayCommand:
        'bun install --os=win32 --cpu=x64 --frozen-lockfile',
    },
  );
});

test('does not add --frozen-lockfile twice when the caller passes it', () => {
  const args = resolveBunInstallInvocation(
    ['--no-frozen-lockfile'],
    {},
    () => true,
    { platform: 'darwin' },
  ).args;
  assert.equal(args.filter((arg) => arg.includes('frozen-lockfile')).length, 1);
  assert.ok(args.includes('--no-frozen-lockfile'));
});

test('falls back to PATH when npm_execpath is missing or stale', () => {
  assert.deepEqual(
    resolveBunInstallInvocation([], {}, () => true, { platform: 'darwin' }).command,
    'bun',
  );
  // Windows 的 restart 管线新开 cmd.exe：残留路径不可用时必须让 cmd 走 PATH。
  const invocation = resolveBunInstallInvocation(
    [],
    { npm_execpath: 'C:/stale/bun.exe' },
    () => false,
    { platform: 'win32', comSpec: 'C:/Windows/System32/cmd.exe' },
  );
  assert.equal(invocation.command, 'C:/Windows/System32/cmd.exe');
  assert.equal(invocation.shell, false);
  assert.equal(invocation.windowsVerbatimArguments, true);
  assert.equal(invocation.env.CINDY_BUN_CMD_ARG_0, 'bun');
  assert.equal(invocation.env.CINDY_BUN_CMD_ARG_1, 'install');
});

test('does not derive platform from environment variables', () => {
  assert.deepEqual(
    resolveBunInstallInvocation([], { platform: 'win32', Platform: 'x64' }, () => true, {
      platform: 'darwin',
    }).command,
    'bun',
  );
});

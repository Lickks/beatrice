/**
 * `terminalTabsOwner` 持久化字段——记录本地
 * `workspace_terminal_tabs` 表当前是哪个账号的。真实 fs 读写(不 mock
 * atomicWriteFileSync),覆盖:
 *   - 跨登录 / 登出存活(它答的是"表是谁的",不是"现在登的是谁")
 *   - 旧文件没有这个字段时读成 null,不抛错(老用户升级)
 */
import { mkdtempSync, rmSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const userDataDir = mkdtempSync(join(tmpdir(), 'awb-store-terminal-owner-'));

vi.mock('electron', () => ({
  app: { getPath: () => userDataDir, on: vi.fn() },
}));

import {
  __testing,
  clearAwbSessionCredentials,
  readAwbTerminalTabsOwner,
  saveAwbSessionCredentials,
  setAwbTerminalTabsOwner,
} from '../store.js';

const credentials = {
  user: 'user-1',
  operator: 'alice',
  displayName: 'Alice',
  nodeId: 'node-a',
  nodeUrl: 'https://node-a.example',
  nodeAccessToken: 'node-secret-a',
  nodeExpiresAt: Date.now() + 900_000,
};

const sessionFile = join(userDataDir, 'awb-session.json');

beforeEach(() => {
  __testing.resetCache();
  if (existsSync(sessionFile)) rmSync(sessionFile, { force: true });
});

afterAll(() => {
  rmSync(userDataDir, { recursive: true, force: true });
});

describe('terminalTabsOwner 持久化', () => {
  it('从未写过时读成 null', () => {
    expect(readAwbTerminalTabsOwner()).toBeNull();
  });

  it('写入后原样读回', () => {
    setAwbTerminalTabsOwner('http://cp.example|alice');
    expect(readAwbTerminalTabsOwner()).toBe('http://cp.example|alice');
  });

  it('登录(换 profile)不抹掉标记 —— 它记的是表归属,不是当前身份', () => {
    setAwbTerminalTabsOwner('http://cp.example|alice');
    saveAwbSessionCredentials(credentials);
    expect(readAwbTerminalTabsOwner()).toBe('http://cp.example|alice');
  });

  it('登出(清 profile)同样不抹掉标记', () => {
    setAwbTerminalTabsOwner('http://cp.example|alice');
    saveAwbSessionCredentials(credentials);
    clearAwbSessionCredentials();
    expect(readAwbTerminalTabsOwner()).toBe('http://cp.example|alice');
  });

  it('旧文件没有 terminalTabsOwner 字段时读成 null,不抛错', () => {
    writeFileSync(
      sessionFile,
      JSON.stringify({
        profile: null,
        lastControlPlaneUrl: 'http://cp.example',
        lastOkAt: null,
        lastError: null,
        // 故意不带 terminalTabsOwner —— 模拟升级前写的旧文件。
      }),
    );
    __testing.resetCache();
    expect(() => readAwbTerminalTabsOwner()).not.toThrow();
    expect(readAwbTerminalTabsOwner()).toBeNull();
  });

  it('跨进程重启存活:写盘后新读一次(resetCache 模拟重启)仍是原值', () => {
    setAwbTerminalTabsOwner('http://cp.example|bob');
    expect(existsSync(sessionFile)).toBe(true);
    const onDisk = JSON.parse(readFileSync(sessionFile, 'utf8')) as { terminalTabsOwner?: string };
    expect(onDisk.terminalTabsOwner).toBe('http://cp.example|bob');
    __testing.resetCache();
    expect(readAwbTerminalTabsOwner()).toBe('http://cp.example|bob');
  });
});

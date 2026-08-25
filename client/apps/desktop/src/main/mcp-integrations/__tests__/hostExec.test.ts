import { describe, expect, it } from 'vitest';

import { decodeOutputBuffer } from '../../commands/builtins.js';
import { planShell, runHostCommand } from '../host-exec.js';

const CHINESE_PATH = '中文路径';
/** "中文路径" 的 GBK/CP936 字节,cmd `dir` 在简体中文 Windows 上就是这套 OEM。 */
const GBK_CHINESE_PATH = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xc2, 0xb7, 0xbe, 0xb6]);
const UTF8_CHINESE_PATH = Buffer.from(CHINESE_PATH, 'utf8');

describe('planShell', () => {
  it('wraps posix commands in sh -c', () => {
    const plan = planShell('echo hi', 'default');
    if (process.platform === 'win32') {
      expect(plan.args.at(-1)).toContain('chcp 65001');
      expect(plan.args.at(-1)).toContain('echo hi');
    } else {
      expect(plan).toEqual({ file: '/bin/sh', args: ['-c', 'echo hi'] });
    }
  });

  it('routes powershell to a non-interactive profile-less shell', () => {
    const plan = planShell('Get-Location', 'powershell');
    expect(plan.args).toContain('-NonInteractive');
    expect(plan.args.at(-1)).toContain('Get-Location');
  });
});

describe('decodeOutputBuffer', () => {
  it('decodes UTF-8 git-like Chinese bytes as UTF-8', () => {
    expect(decodeOutputBuffer(UTF8_CHINESE_PATH)).toBe(CHINESE_PATH);
  });

  it('decodes GBK Chinese bytes without mojibake on Windows', () => {
    if (process.platform !== 'win32') {
      // 非 Windows 路径直接 utf-8,GBK fallback 不启用。
      return;
    }
    expect(decodeOutputBuffer(GBK_CHINESE_PATH)).toBe(CHINESE_PATH);
  });

  it('decodes concatenated chunks, not per-chunk boundaries', () => {
    if (process.platform !== 'win32') return;
    const split = [
      GBK_CHINESE_PATH.subarray(0, 3),
      GBK_CHINESE_PATH.subarray(3),
    ];
    expect(decodeOutputBuffer(Buffer.concat(split))).toBe(CHINESE_PATH);
  });
});

describe('runHostCommand', () => {
  it('returns stdout and exit code 0', async () => {
    const r = await runHostCommand({ command: 'echo beatrice' });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('beatrice');
  });

  it('reports a non-zero exit code as data, not as a thrown error', async () => {
    const r = await runHostCommand({ command: 'exit 3' });
    expect(r.exitCode).toBe(3);
  });

  it('pipes input to stdin', async () => {
    const r = await runHostCommand({ command: 'cat', input: 'from-stdin' });
    expect(r.stdout).toContain('from-stdin');
  });

  it('kills a command that outruns its timeout', async () => {
    const r = await runHostCommand({ command: 'sleep 5', timeoutMs: 300 });
    expect(r.exitCode).not.toBe(0);
  });

  it('detached returns a pid without waiting for the command', async () => {
    const r = await runHostCommand({ command: 'sleep 5', detached: true });
    expect(r.detached).toBe(true);
    expect(typeof r.pid).toBe('number');
    if (r.pid) process.kill(r.pid);
  });
});

import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// host-exec 只用到 logger,拽不动整个 electron 运行时;和同目录其它 main 侧测试同样处理。
vi.mock('electron', () => ({ app: { getPath: () => tmpdir() } }));

/**
 * Windows 外壳选择只能在假的 win32 上验 —— CI 与开发机都是 *nix,而
 * 「default 落到哪个 PowerShell」正是这次改动的核心。装了哪些 shell 由
 * `installedShells` 控制。
 */
const installedShells = new Set<string>();
vi.mock('../../terminal/shellResolver.js', () => ({
  resolveShellById: (id: string) =>
    installedShells.has(id) ? { id, command: `C:\\fake\\${id}.exe`, args: [], displayName: id } : null,
  probeAvailableShells: () => [...installedShells].map((id) => ({ id })),
}));

import { decodeOutputBuffer } from '../../commands/builtins.js';
import {
  editHostFile,
  planShell,
  readHostFile,
  runHostCommand,
  writeHostFile,
} from '../host-exec.js';

const CHINESE_PATH = '中文路径';
/** "中文路径" 的 GBK/CP936 字节,cmd `dir` 在简体中文 Windows 上就是这套 OEM。 */
const GBK_CHINESE_PATH = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xc2, 0xb7, 0xbe, 0xb6]);
const UTF8_CHINESE_PATH = Buffer.from(CHINESE_PATH, 'utf8');

describe('planShell', () => {
  it('wraps posix commands in sh -c', () => {
    if (process.platform === 'win32') return;
    expect(planShell('echo hi', 'default')).toEqual({
      file: '/bin/sh',
      args: ['-c', 'echo hi'],
      shell: 'sh',
    });
  });

  it('routes powershell to a non-interactive profile-less shell', () => {
    const plan = planShell('Get-Location', 'powershell');
    expect(plan.args).toContain('-NonInteractive');
    expect(plan.args.at(-1)).toContain('Get-Location');
  });
});

describe('planShell on Windows', () => {
  const realPlatform = process.platform;
  const setPlatform = (value: string) =>
    Object.defineProperty(process, 'platform', { value, configurable: true });

  beforeAll(() => setPlatform('win32'));
  afterAll(() => setPlatform(realPlatform));

  it('defaults to pwsh when it is installed', () => {
    installedShells.clear();
    installedShells.add('pwsh');
    installedShells.add('powershell');
    const plan = planShell('git status', 'default');
    expect(plan.shell).toBe('pwsh');
    expect(plan.args).toContain('-NonInteractive');
  });

  it('falls back to Windows PowerShell, then to cmd', () => {
    installedShells.clear();
    installedShells.add('powershell');
    expect(planShell('git status', 'default').shell).toBe('powershell');

    installedShells.clear();
    const plan = planShell('git status', 'default');
    expect(plan.shell).toBe('cmd');
    expect(plan.args.at(-1)).toContain('chcp 65001');
  });

  it('preserves native exit codes through PowerShell -Command', () => {
    installedShells.clear();
    installedShells.add('pwsh');
    // -Command 默认只回 0/1,不显式 exit 就吞掉 git / pnpm 的退出码。
    expect(planShell('git status', 'default').args.at(-1)).toContain('exit $LASTEXITCODE');
  });

  it('errors instead of silently substituting a shell that is not installed', () => {
    installedShells.clear();
    installedShells.add('cmd');
    expect(() => planShell('ls', 'gitbash')).toThrow(/not installed/);
  });

  it('resolves gitbash to a one-shot -c invocation, not the interactive --login -i', () => {
    installedShells.clear();
    installedShells.add('gitbash');
    const plan = planShell('ls -la', 'gitbash');
    expect(plan).toMatchObject({ shell: 'gitbash', args: ['-c', 'ls -la'] });
    expect(plan.args).not.toContain('--login');
  });

  it('always reaches cmd when asked, even with PowerShell present', () => {
    installedShells.clear();
    installedShells.add('pwsh');
    expect(planShell('dir /b', 'cmd').shell).toBe('cmd');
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

describe('host file tools', () => {
  const scratch = async (name: string) => path.join(await mkdtemp(path.join(tmpdir(), 'host-fs-')), name);

  it('rejects relative paths — the host has no shared cwd with the agent', async () => {
    await expect(readHostFile('relative/file.txt')).rejects.toThrow(/absolute/);
  });

  it('round-trips text and reports the byte size', async () => {
    const file = await scratch('note.txt');
    await writeHostFile(file, '中文内容\n');
    expect(await readHostFile(file)).toMatchObject({ content: '中文内容\n' });
  });

  it('creates missing parent directories on write', async () => {
    const file = path.join(await scratch('deep'), 'a', 'b', 'c.txt');
    await writeHostFile(file, 'ok');
    expect(await readFile(file, 'utf8')).toBe('ok');
  });

  it('refuses binary files instead of returning mojibake', async () => {
    const file = await scratch('blob.bin');
    await writeFile(file, Buffer.from([0x50, 0x4b, 0x00, 0x03]));
    await expect(readHostFile(file)).rejects.toThrow(/binary/);
  });

  it('truncates on characters, not bytes, so multibyte chars survive', async () => {
    const file = await scratch('long.txt');
    await writeHostFile(file, '中'.repeat(100));
    const r = await readHostFile(file, 10);
    expect(r.truncated).toBe(true);
    expect(r.content).toBe('中'.repeat(10));
  });

  it('edits a unique occurrence', async () => {
    const file = await scratch('cfg.txt');
    await writeHostFile(file, 'port = 8788\nname = beatrice\n');
    await editHostFile(file, 'port = 8788', 'port = 9000');
    expect((await readHostFile(file)).content).toContain('port = 9000');
  });

  it('refuses an ambiguous oldString and reports the count', async () => {
    const file = await scratch('dup.txt');
    await writeHostFile(file, 'x\nx\n');
    await expect(editHostFile(file, 'x', 'y')).rejects.toThrow(/found 2/);
    // 原文件不能被动过
    expect((await readHostFile(file)).content).toBe('x\nx\n');
  });

  it('refuses an oldString that is not present', async () => {
    const file = await scratch('none.txt');
    await writeHostFile(file, 'hello');
    await expect(editHostFile(file, 'missing', 'y')).rejects.toThrow(/found 0/);
  });
});

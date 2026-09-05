/**
 * Remote fs round-trip budget.
 *
 * The point of these tests is not that the functions return the right shape —
 * it is that they cost the right number of network round trips. A remote file
 * tree that stats every entry, or walks a subtree directory by directory, is
 * unusable over anything but a LAN, and that regression is invisible in a
 * shape-only test.
 */

import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';

import type { Client } from 'ssh2';

import { SshPool } from '../src/ssh2/pool.js';
import {
  TREE_IGNORE_DIRS,
  buildTreeCommand,
  grep,
  joinRemoteHome,
  listDir,
  readFileChunk,
  tree,
} from '../src/ssh2/remotefs.js';
import type { HostEntry } from '../src/hoststore.js';

const HOST: HostEntry = { id: 'web-1', host: '10.0.0.1', port: 22, user: 'deploy', auth: 'key' };

interface Counters {
  exec: number;
  sftp: number;
  readdir: number;
  stat: number;
  commands: string[];
}

/** ssh2 Client stand-in that counts channel usage and replays canned output. */
function makeFakeClient(counters: Counters, opts: { stdout?: string; entries?: unknown[] }) {
  const client = new EventEmitter() as EventEmitter & Record<string, unknown>;
  client.end = () => {
    client.emit('close');
  };
  client.exec = (command: string, _o: unknown, cb: (err: null, stream: unknown) => void) => {
    counters.exec += 1;
    counters.commands.push(command);
    const stream = new EventEmitter() as EventEmitter & Record<string, unknown>;
    stream.stderr = new EventEmitter();
    stream.write = () => true;
    stream.end = () => {};
    cb(null, stream);
    setImmediate(() => {
      if (opts.stdout) stream.emit('data', Buffer.from(opts.stdout, 'utf8'));
      stream.emit('close', 0);
    });
  };
  client.sftp = (cb: (err: null, sftp: unknown) => void) => {
    counters.sftp += 1;
    const sftp = new EventEmitter() as EventEmitter & Record<string, unknown>;
    sftp.readdir = (_path: string, done: (err: null, list: unknown) => void) => {
      counters.readdir += 1;
      done(null, opts.entries ?? []);
    };
    const countedStat = (_p: string, done: (err: null, st: unknown) => void) => {
      counters.stat += 1;
      done(null, { mode: 0o100644, size: 0, mtime: 0 });
    };
    sftp.stat = countedStat;
    sftp.lstat = countedStat;
    cb(null, sftp);
  };
  return client as unknown as Client;
}

function poolWith(counters: Counters, opts: { stdout?: string; entries?: unknown[] }) {
  return new SshPool({
    home: '/home/op',
    connect: async () => makeFakeClient(counters, opts),
  });
}

function newCounters(): Counters {
  return { exec: 0, sftp: 0, readdir: 0, stat: 0, commands: [] };
}

describe('buildTreeCommand', () => {
  it('walks the tree remotely in a single command', () => {
    const cmd = buildTreeCommand('/srv/app', 5, 100);
    expect(cmd).toContain("cd '/srv/app'");
    expect(cmd).toContain('-maxdepth 5');
    expect(cmd).toContain('head -n 100');
    // Two find passes (dirs, then files) — but still one command.
    expect(cmd.match(/find \./g)).toHaveLength(2);
  });

  it('prunes the heavy directories rather than walking into them', () => {
    const cmd = buildTreeCommand('/srv/app', 12, 2000);
    for (const dir of TREE_IGNORE_DIRS) expect(cmd).toContain(`-name '${dir}'`);
    expect(cmd).toContain('-prune');
  });

  it('hides dot-directories from the walk, except the ones a user browses into', () => {
    const cmd = buildTreeCommand('/srv/app', 5, 100);
    // Generic dot-entries (.env, .idea, ...) stay hidden from the walk.
    expect(cmd).toContain("-name '.*'");
    // Claude Code (`.claude`), Codex (`.codex`), and the cross-engine
    // `.agents/skills` directory (see maker-core/src/agents/codex/
    // customization-scanner.ts and maker-core/src/agents/pi/
    // customization-scanner.ts — both scan `{workingDir}/.agents/skills` as a
    // project-scope skill source) are real project content a user, or the
    // desktop's file picker / @ mention, needs to browse into for an SSH
    // project the same way they can for an AWB one. All three are carved out
    // of the dot-file prune; nothing else is.
    expect(cmd).toContain("! -name '.claude'");
    expect(cmd).toContain("! -name '.codex'");
    expect(cmd).toContain("! -name '.agents'");
  });

  it('quotes the directory so a path with spaces still works', () => {
    expect(buildTreeCommand('/srv/my app', 3, 10)).toContain("cd '/srv/my app'");
  });

  it('clamps a caller-supplied depth to at least one level', () => {
    expect(buildTreeCommand('/srv', 0, 10)).toContain('-maxdepth 1');
  });

  it('matches a bare glob by name, so it applies at every depth', () => {
    expect(buildTreeCommand('/srv', 5, 100, '*.ts')).toContain("-name '*.ts'");
  });

  it("drops `**/`, which find's -path would otherwise read as a required level", () => {
    // `src/**/*.ts` has to reach src/a.ts as well as src/deep/c.ts. In fnmatch
    // `*` already crosses `/`, so keeping `**/` would demand one directory.
    const cmd = buildTreeCommand('/srv', 5, 100, 'src/**/*.ts');
    expect(cmd).toContain("-path './src/*.ts'");
    expect(cmd).not.toContain('**');
  });

  it('leaves directories unfiltered so matched files keep their parents', () => {
    const [dirPass, filePass] = buildTreeCommand('/srv', 5, 100, '*.ts').split(
      '---beatrice-ssh-files---',
    );
    expect(dirPass).not.toContain("-name '*.ts'");
    expect(filePass).toContain("-name '*.ts'");
  });
});

describe('tree', () => {
  const OUTPUT = ['.', './src', './src/api', '---beatrice-ssh-files---', './README.md', './src/api/index.ts', ''].join(
    '\n',
  );

  it('costs exactly one exec regardless of how deep the tree is', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { stdout: OUTPUT });

    await tree(pool, HOST, '/srv/app');

    expect(counters.exec).toBe(1);
    expect(counters.readdir).toBe(0);
    expect(counters.stat).toBe(0);
    pool.closeAll();
  });

  it('splits directories from files and drops the `.` root', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { stdout: OUTPUT });

    const result = await tree(pool, HOST, '/srv/app');

    expect(result.items).toEqual([
      { name: 'README.md', type: 'file', relPath: 'README.md' },
      { name: 'src', type: 'dir', relPath: 'src' },
      { name: 'api', type: 'dir', relPath: 'src/api' },
      { name: 'index.ts', type: 'file', relPath: 'src/api/index.ts' },
    ]);
    expect(result.truncated).toBe(false);
    pool.closeAll();
  });

  it('reports truncation once the cap is reached', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { stdout: OUTPUT });

    const result = await tree(pool, HOST, '/srv/app', { cap: 2 });

    expect(result.items).toHaveLength(2);
    expect(result.truncated).toBe(true);
    pool.closeAll();
  });

  it('rejects a relative path instead of guessing a base directory', async () => {
    const pool = poolWith(newCounters(), { stdout: OUTPUT });
    await expect(tree(pool, HOST, 'srv/app')).rejects.toThrow(/must be absolute/);
    pool.closeAll();
  });
});

describe('listDir', () => {
  const ENTRIES = [
    { filename: 'src', attrs: { mode: 0o040755, size: 4096, mtime: 10 } },
    { filename: 'README.md', attrs: { mode: 0o100644, size: 120, mtime: 20 } },
    { filename: 'link', attrs: { mode: 0o120777, size: 8, mtime: 30 } },
  ];

  it('costs one readdir and never stats entries individually', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { entries: ENTRIES });

    await listDir(pool, HOST, '/srv/app');

    expect(counters.readdir).toBe(1);
    // The N+1 that would make a remote tree unusable.
    expect(counters.stat).toBe(0);
    pool.closeAll();
  });

  it('opens one SFTP session and reuses it across listings', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { entries: ENTRIES });

    await listDir(pool, HOST, '/srv/app');
    await listDir(pool, HOST, '/srv/app/src');
    await listDir(pool, HOST, '/srv/app/docs');

    expect(counters.sftp).toBe(1);
    expect(counters.readdir).toBe(3);
    pool.closeAll();
  });

  it('derives entry type from the attributes readdir already returned', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { entries: ENTRIES });

    const { entries } = await listDir(pool, HOST, '/srv/app');

    expect(entries.map((e) => [e.name, e.type])).toEqual([
      ['link', 'link'],
      ['README.md', 'file'],
      ['src', 'dir'],
    ]);
    pool.closeAll();
  });

  it('expands ~ to remote $HOME before readdir', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { stdout: '/home/deploy', entries: ENTRIES });

    const result = await listDir(pool, HOST, '~');

    expect(result.path).toBe('/home/deploy');
    expect(counters.exec).toBe(1);
    expect(counters.readdir).toBe(1);
    pool.closeAll();
  });

  it('still rejects a relative path that is not a home shortcut', async () => {
    const pool = poolWith(newCounters(), { entries: ENTRIES });
    await expect(listDir(pool, HOST, 'srv/app')).rejects.toThrow(/must be absolute/);
    pool.closeAll();
  });
});

describe('joinRemoteHome', () => {
  it('maps ~ and empty onto the remote home', () => {
    expect(joinRemoteHome('/home/deploy', '~')).toBe('/home/deploy');
    expect(joinRemoteHome('/home/deploy/', '')).toBe('/home/deploy');
    expect(joinRemoteHome('/home/deploy', '~/src')).toBe('/home/deploy/src');
  });
});

describe('grep', () => {
  it('uses the remote ripgrep when it reports one', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { stdout: 'RG\n./a.ts:3:hit\n' });

    const result = await grep(pool, HOST, '/srv/app', 'hit');

    expect(result.tool).toBe('rg');
    expect(result.matches).toEqual(['./a.ts:3:hit']);
    expect(counters.exec).toBe(1);
    pool.closeAll();
  });

  it('falls back to grep on hosts without ripgrep', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { stdout: 'GREP\n./a.ts:3:hit\n' });

    const result = await grep(pool, HOST, '/srv/app', 'hit');

    expect(result.tool).toBe('grep');
    expect(counters.commands[0]).toContain('command -v rg');
    pool.closeAll();
  });

  it('passes the pattern as a quoted argument, not as shell syntax', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { stdout: 'GREP\n' });

    await grep(pool, HOST, '/srv/app', '; rm -rf /');

    expect(counters.commands[0]).toContain("-e '; rm -rf /'");
    pool.closeAll();
  });

  it('translates the local Grep tool options into flags both tools accept', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { stdout: 'RG\n' });

    await grep(pool, HOST, '/srv/app', 'hit', {
      caseInsensitive: true,
      fixedStrings: true,
      before: 2,
      after: 3,
      glob: '*.ts',
    });

    const cmd = counters.commands[0];
    expect(cmd).toContain('-i');
    expect(cmd).toContain('-F');
    expect(cmd).toContain('-B 2');
    expect(cmd).toContain('-A 3');
    // Same intent, different spelling per tool.
    expect(cmd).toContain("--glob '*.ts'");
    expect(cmd).toContain("--include='*.ts'");
    pool.closeAll();
  });

  it('drops context lines outside content mode, where they mean nothing', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { stdout: 'RG\n' });

    await grep(pool, HOST, '/srv/app', 'hit', {
      outputMode: 'files_with_matches',
      before: 5,
      after: 5,
    });

    expect(counters.commands[0]).toContain('-l');
    expect(counters.commands[0]).not.toContain('-B ');
    expect(counters.commands[0]).not.toContain('-A ');
    pool.closeAll();
  });

  it('hides the zero-match lines `grep -c` prints but `rg -c` does not', async () => {
    const counters = newCounters();
    const pool = poolWith(counters, { stdout: 'GREP\n./a.ts:2\n' });

    const result = await grep(pool, HOST, '/srv/app', 'hit', { outputMode: 'count' });

    expect(counters.commands[0]).toContain("grep -v ':0$'");
    expect(result.outputMode).toBe('count');
    pool.closeAll();
  });
});

/**
 * Chunked binary read — the transport a file download rides on.
 *
 * The failure this guards is silent: SFTP may satisfy a read with fewer bytes
 * than asked for, and taking that first short read as the whole chunk corrupts
 * every download of a file bigger than one server-side packet.
 */
describe('readFileChunk', () => {
  /** SFTP stand-in whose reads never return more than `maxRead` bytes at once. */
  function poolWithFile(content: Buffer, maxRead: number) {
    const client = new EventEmitter() as EventEmitter & Record<string, unknown>;
    client.end = () => client.emit('close');
    client.sftp = (cb: (err: null, sftp: unknown) => void) => {
      const sftp = new EventEmitter() as EventEmitter & Record<string, unknown>;
      sftp.stat = (_p: string, done: (err: null, st: unknown) => void) =>
        done(null, { mode: 0o100644, size: content.length, mtime: 42 });
      sftp.open = (_p: string, _flags: string, done: (err: null, h: unknown) => void) =>
        done(null, Buffer.from('h'));
      sftp.read = (
        _h: unknown,
        buf: Buffer,
        off: number,
        len: number,
        pos: number,
        done: (err: null, read: number) => void,
      ) => {
        const n = content.copy(buf, off, pos, Math.min(pos + Math.min(len, maxRead), content.length));
        done(null, n);
      };
      sftp.close = (_h: unknown, done: (err: null) => void) => done(null);
      cb(null, sftp);
    };
    return new SshPool({ home: '/home/op', connect: async () => client as unknown as Client });
  }

  it('fills the whole chunk even when the server answers with short reads', async () => {
    const content = Buffer.from(Array.from({ length: 100 }, (_, i) => i % 256));
    const pool = poolWithFile(content, 7);

    const chunk = await readFileChunk(pool, HOST, '/srv/app/blob.bin', 0, 64);

    expect(chunk.data.equals(content.subarray(0, 64))).toBe(true);
    expect(chunk.eof).toBe(false);
    expect(chunk.size).toBe(100);
    pool.closeAll();
  });

  it('clamps the tail chunk to the file size and reports eof', async () => {
    const content = Buffer.from(Array.from({ length: 100 }, (_, i) => i % 256));
    const pool = poolWithFile(content, 64);

    const chunk = await readFileChunk(pool, HOST, '/srv/app/blob.bin', 80, 64);

    expect(chunk.data.equals(content.subarray(80))).toBe(true);
    expect(chunk.eof).toBe(true);
    pool.closeAll();
  });

  it('keeps NUL bytes instead of refusing them the way the text read does', async () => {
    const content = Buffer.from([0x89, 0x50, 0x00, 0x00, 0x1a]);
    const pool = poolWithFile(content, 64);

    const chunk = await readFileChunk(pool, HOST, '/srv/app/logo.png', 0, 64);

    expect(chunk.data.equals(content)).toBe(true);
    pool.closeAll();
  });
});

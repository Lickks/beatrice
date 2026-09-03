/**
 * host_glob / host_grep —— Claude 在用户这台机器上「按名字找」与「按内容搜」
 * 的唯一手段(它的原生 Glob / Grep 指向的是会话所在的服务器)。
 *
 * 这里跑的是真实文件系统:遍历、忽略规则、glob 翻译和上下文行都只有在真目录上
 * 才验得准。
 */

import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => tmpdir() } }));

import { globHostFiles, grepHostFiles, globToRegExp } from '../host-search.js';

let root: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'host-search-'));
  await mkdir(path.join(root, 'src', 'deep'), { recursive: true });
  await mkdir(path.join(root, 'tests'), { recursive: true });
  await mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
  await mkdir(path.join(root, '.git'), { recursive: true });
  await writeFile(path.join(root, 'readme.md'), 'alpha\nBETA\n');
  await writeFile(path.join(root, 'src', 'a.ts'), 'const beta = 1;\nexport default beta;\n');
  await writeFile(path.join(root, 'src', 'b.js'), 'var x = 2;\n');
  await writeFile(path.join(root, 'src', 'deep', 'c.ts'), 'line1\nbeta here\nline3\n');
  await writeFile(path.join(root, 'tests', 'd.test.ts'), 'describe("beta", () => {});\n');
  await writeFile(path.join(root, 'node_modules', 'pkg', 'index.js'), 'beta in a dep\n');
  await writeFile(path.join(root, '.git', 'config'), 'beta in git\n');
  await writeFile(path.join(root, 'blob.bin'), Buffer.from([0x50, 0x00, 0x4b, 0x03]));
});

describe('globToRegExp', () => {
  it('matches a bare pattern at any depth, like the local Glob tool', () => {
    const re = globToRegExp('*.ts');
    expect(re.test('a.ts')).toBe(true);
    expect(re.test('src/deep/c.ts')).toBe(true);
    expect(re.test('a.js')).toBe(false);
  });

  it('treats `**/` as any number of directories, including none', () => {
    const re = globToRegExp('src/**/*.ts');
    // The zero-directory case is the one a naive translation drops.
    expect(re.test('src/a.ts')).toBe(true);
    expect(re.test('src/deep/c.ts')).toBe(true);
    expect(re.test('tests/d.ts')).toBe(false);
  });

  it('keeps a single star inside one path segment', () => {
    const re = globToRegExp('src/*.ts');
    expect(re.test('src/a.ts')).toBe(true);
    expect(re.test('src/deep/c.ts')).toBe(false);
  });

  it('does not let a dot in the pattern match any character', () => {
    expect(globToRegExp('a.ts').test('axts')).toBe(false);
  });
});

describe('globHostFiles', () => {
  it('finds matching files at every depth', async () => {
    const r = await globHostFiles(root, '*.ts');
    expect(r.files).toEqual(['src/a.ts', 'src/deep/c.ts', 'tests/d.test.ts']);
  });

  it('honours a path-shaped pattern', async () => {
    expect((await globHostFiles(root, 'src/**/*.ts')).files).toEqual(['src/a.ts', 'src/deep/c.ts']);
  });

  it('skips heavy and dot directories', async () => {
    const r = await globHostFiles(root, '*');
    expect(r.files.some((f) => f.startsWith('node_modules/'))).toBe(false);
    expect(r.files.some((f) => f.startsWith('.git/'))).toBe(false);
  });

  it('flags truncation instead of silently returning a short list', async () => {
    const r = await globHostFiles(root, '*', { cap: 2 });
    expect(r.files).toHaveLength(2);
    expect(r.truncated).toBe(true);
  });
});

describe('grepHostFiles', () => {
  it('reports path, line number and the matching line', async () => {
    const r = await grepHostFiles(root, 'beta', { glob: '*.ts' });
    expect(r.matches).toContain('src/a.ts:1:const beta = 1;');
    expect(r.matches).toContain('src/deep/c.ts:2:beta here');
  });

  it('is case sensitive unless asked otherwise', async () => {
    expect((await grepHostFiles(root, 'BETA')).matches.some((m) => m.includes('readme.md'))).toBe(
      true,
    );
    const insensitive = await grepHostFiles(root, 'BETA', { caseInsensitive: true });
    expect(insensitive.matches.some((m) => m.includes('src/a.ts'))).toBe(true);
  });

  it('returns context lines so a second read is not needed', async () => {
    const r = await grepHostFiles(root, 'beta here', { before: 1, after: 1 });
    expect(r.matches).toEqual([
      'src/deep/c.ts-1-line1',
      'src/deep/c.ts:2:beta here',
      'src/deep/c.ts-3-line3',
    ]);
  });

  it('lists only the files when asked, for scoping a search', async () => {
    const r = await grepHostFiles(root, 'beta', { outputMode: 'files_with_matches', glob: '*.ts' });
    expect(r.matches).toEqual(['src/a.ts', 'src/deep/c.ts', 'tests/d.test.ts']);
  });

  it('counts per file, omitting files with no match', async () => {
    const r = await grepHostFiles(root, 'beta', { outputMode: 'count', glob: '*.ts' });
    expect(r.matches).toContain('src/a.ts:2');
    expect(r.matches.some((m) => m.startsWith('src/b.js'))).toBe(false);
  });

  it('treats the pattern literally when fixedStrings is set', async () => {
    expect((await grepHostFiles(root, 'b.ta', { fixedStrings: true })).matches).toEqual([]);
    // The same pattern as a regex does match, which is what makes the flag useful.
    expect((await grepHostFiles(root, 'b.ta')).matches.length).toBeGreaterThan(0);
  });

  it('skips binaries and dependency directories', async () => {
    const r = await grepHostFiles(root, 'beta');
    expect(r.matches.some((m) => m.startsWith('node_modules/'))).toBe(false);
    expect(r.matches.some((m) => m.startsWith('blob.bin'))).toBe(false);
  });

  it('reports a bad regular expression instead of throwing something opaque', async () => {
    await expect(grepHostFiles(root, '([')).rejects.toThrow(/invalid regular expression/);
  });

  it('stops at maxMatches and says so', async () => {
    const r = await grepHostFiles(root, 'beta', { maxMatches: 1 });
    expect(r.matches).toHaveLength(1);
    expect(r.truncated).toBe(true);
  });
});

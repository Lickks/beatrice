import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BrowserWorkspaceUploads } from '../workspace-upload.js';

let root: string;
let uploads: BrowserWorkspaceUploads;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-workspace-upload-test-'));
  uploads = new BrowserWorkspaceUploads(vi.fn());
});

afterEach(async () => {
  await uploads.dispose();
  await fs.rm(root, { recursive: true, force: true });
});

it('preserves original names and bytes after the browser selects files', async () => {
  let selected: string[] = [];
  const result = await uploads.upload(root, ['one/report.txt', 'two/report.txt'], async (source, chunk) => {
    await chunk(Buffer.from(source));
    await chunk(Buffer.from([0, 255]));
  }, async (paths) => {
    selected = paths;
    return { ok: true, action: 'upload' };
  });
  expect(result.ok).toBe(true);
  expect(selected.map(file => path.basename(file))).toEqual(['report.txt', 'report.txt']);
  expect(await Promise.all(selected.map(file => fs.readFile(file)))).toEqual(
    ['one/report.txt', 'two/report.txt'].map(source => Buffer.concat([Buffer.from(source), Buffer.from([0, 255])])),
  );
  await uploads.dispose();
  expect(await fs.readdir(root)).toEqual([]);
});

it('removes a partially staged batch and leaves the page alone when a file fails', async () => {
  const dispatch = vi.fn();
  await expect(uploads.upload(root, ['first.txt', 'missing.txt'], async (source, chunk) => {
    if (source === 'missing.txt') throw new Error('missing file');
    await chunk(Buffer.from('first'));
  }, dispatch)).rejects.toThrow('missing.txt');
  expect(dispatch).not.toHaveBeenCalled();
  expect(await fs.readdir(root)).toEqual([]);
});

it.each(['../report.txt', '/report.txt', 'C:\\\\report.txt', 'folder/.git/config', '.env.local'])(
  'rejects %s before requesting any file', async (source) => {
    const download = vi.fn();
    await expect(uploads.upload(root, [source], download, vi.fn())).rejects.toThrow();
    expect(download).not.toHaveBeenCalled();
  },
);

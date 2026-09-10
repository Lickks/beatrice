/**
 * FileServiceClient ↔ runFileService over in-memory PassThrough streams,
 * with a temp directory standing in for the remote disk.
 */

import { PassThrough } from 'node:stream';
import {
  mkdtemp,
  mkdir,
  rm,
  symlink,
  writeFile as fsWriteFile,
  readFile as fsReadFile,
  stat as fsStat,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FileServiceClient, type FileServiceStream } from '../src/fileservice/client.js';
import { runFileService } from '../src/fileservice/daemon.js';
import {
  FILE_SERVICE_BUNDLE_VERSION,
  FILE_SERVICE_SCHEMA_VERSION,
} from '../src/fileservice/protocol.js';

function memoryStream(toServer: PassThrough, fromServer: PassThrough): FileServiceStream {
  return {
    write: (data) => void toServer.write(data),
    onStdout: (cb) => {
      const handler = (chunk: Buffer | string): void =>
        cb(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
      fromServer.on('data', handler);
      return () => fromServer.off('data', handler);
    },
    onStdoutBytes: (cb) => {
      const handler = (chunk: Buffer | string): void =>
        cb(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      fromServer.on('data', handler);
      return () => fromServer.off('data', handler);
    },
    onStderr: () => () => {},
    onClose: (cb) => {
      const handler = (): void => cb({ code: 0, signal: null });
      fromServer.on('end', handler);
      return () => fromServer.off('end', handler);
    },
    onError: () => () => {},
    kill: () => {
      toServer.end();
    },
  };
}

const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

describe('file-service daemon', () => {
  let root: string;
  let toServer: PassThrough;
  let fromServer: PassThrough;
  let serverDone: Promise<void>;
  let client: FileServiceClient;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'be-fs-'));
    await mkdir(path.join(root, 'src'));
    await fsWriteFile(path.join(root, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
    await fsWriteFile(path.join(root, 'README.md'), '# hi\n', 'utf8');
    await fsWriteFile(path.join(root, 'Zed.txt'), 'z\n', 'utf8');
    await fsWriteFile(path.join(root, 'blob.bin'), Buffer.from([0x89, 0x50, 0x00, 0x0a]));

    toServer = new PassThrough();
    fromServer = new PassThrough();
    serverDone = runFileService(toServer, fromServer, { logger: silent, rgAvailable: false });
    client = new FileServiceClient({
      stream: memoryStream(toServer, fromServer),
      requestTimeoutMs: 3000,
    });
  });

  afterEach(async () => {
    client.dispose();
    await serverDone;
    await rm(root, { recursive: true, force: true });
  });

  it('handshake reports matching schema and bundle versions', async () => {
    const info = await client.connect();
    expect(info.schemaVersion).toBe(FILE_SERVICE_SCHEMA_VERSION);
    expect(info.bundleVersion).toBe(FILE_SERVICE_BUNDLE_VERSION);
    expect(info.pid).toBe(process.pid);
    expect(info.platform).toBe(process.platform);
    expect(typeof info.rgAvailable).toBe('boolean');
    expect(info.rgAvailable).toBe(false);
  });

  it('listDir returns absolute path, lstat types, and case-insensitive name order', async () => {
    await client.connect();
    const listed = await client.request('listDir', { path: root });
    expect(listed.path).toBe(root);
    const names = listed.entries.map((e) => e.name);
    expect(names).toEqual([...names].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())));
    expect(names).toContain('src');
    expect(names).toContain('README.md');
    expect(names).toContain('Zed.txt');
    expect(listed.entries.find((e) => e.name === 'src')?.type).toBe('dir');
    expect(listed.entries.find((e) => e.name === 'README.md')?.type).toBe('file');
  });

  it('reports a symlinked directory as a dir, not a link', async () => {
    // The desktop panel collapses `link` to a file, so a linked directory was
    // downloaded as a single file and the remote read failed ("not a file").
    if (process.platform === 'win32' && !process.env.CI) return;
    await client.connect();
    const linkDir = path.join(root, 'linked-src');
    const linkFile = path.join(root, 'linked-readme');
    try {
      await symlink(path.join(root, 'src'), linkDir, 'dir');
      await symlink(path.join(root, 'README.md'), linkFile, 'file');
    } catch {
      return; // Symlink creation needs privileges on some hosts.
    }

    const listed = await client.request('listDir', { path: root });

    expect(listed.entries.find((e) => e.name === 'linked-src')?.type).toBe('dir');
    expect(listed.entries.find((e) => e.name === 'linked-readme')?.type).toBe('file');
    const stat = await client.request('stat', { path: linkDir });
    expect(stat.type).toBe('dir');
  });

  it('readFile returns text, line slices, and BINARY_FILE for NUL content', async () => {
    await client.connect();
    const file = await client.request('readFile', { path: path.join(root, 'src', 'a.ts') });
    expect(file.content).toBe('export const a = 1;\n');
    expect(file.truncated).toBe(false);
    expect(file.size).toBe(Buffer.byteLength('export const a = 1;\n'));
    expect(file.startLine).toBeUndefined();

    const sliced = await client.request('readFile', {
      path: path.join(root, 'src', 'a.ts'),
      offset: 1,
      limit: 1,
    });
    expect(sliced.content).toBe('export const a = 1;');
    expect(sliced.startLine).toBe(1);
    expect(sliced.totalLines).toBe(1);

    await expect(client.request('readFile', { path: path.join(root, 'src') })).rejects.toMatchObject({
      code: 'OPERATION_FAILED',
      message: expect.stringMatching(/path is a directory/),
    });
  });

  it('readFile returns BINARY_FILE when the file contains NUL', async () => {
    await client.connect();
    await expect(client.request('readFile', { path: path.join(root, 'blob.bin') })).rejects.toMatchObject({
      code: 'BINARY_FILE',
    });
  });

  it('writeFile conflict policy matches remotefs.writeFile', async () => {
    await client.connect();
    const target = path.join(root, 'README.md');
    const before = await fsStat(target);
    const expected = { expectedMtime: Math.floor(before.mtimeMs / 1000), expectedSize: Number(before.size) };

    const unseen = await client.request('writeFile', {
      path: target,
      content: '# unseen\n',
      checkConflict: true,
    });
    expect(unseen).toMatchObject({ conflict: true, reason: 'exists-unseen' });
    expect(await fsReadFile(target, 'utf8')).toBe('# hi\n');

    const changed = await client.request('writeFile', {
      path: target,
      content: '# changed\n',
      checkConflict: true,
      expectedMtime: expected.expectedMtime,
      expectedSize: expected.expectedSize + 99,
    });
    expect(changed).toMatchObject({ conflict: true, reason: 'changed' });
    expect(await fsReadFile(target, 'utf8')).toBe('# hi\n');

    const matched = await client.request('writeFile', {
      path: target,
      content: '# matched\n',
      checkConflict: true,
      ...expected,
    });
    expect(matched).toMatchObject({ conflict: false, path: target });
    expect(await fsReadFile(target, 'utf8')).toBe('# matched\n');

    const unconditional = await client.request('writeFile', {
      path: target,
      content: '# editor\n',
    });
    expect(unconditional).toMatchObject({ conflict: false });
    expect(await fsReadFile(target, 'utf8')).toBe('# editor\n');

    const created = path.join(root, 'nested', 'new.txt');
    const fresh = await client.request('writeFile', {
      path: created,
      content: 'hello\n',
      checkConflict: true,
    });
    expect(fresh).toMatchObject({ conflict: false, path: created });
    expect(await fsReadFile(created, 'utf8')).toBe('hello\n');
  });

  it('watchStart returns UNKNOWN_METHOD', async () => {
    await client.connect();
    await expect(client.request('watchStart', { path: root })).rejects.toMatchObject({
      code: 'UNKNOWN_METHOD',
    });
    await expect(client.request('searchStart', { path: root, query: 'x' })).rejects.toMatchObject({
      code: 'UNKNOWN_METHOD',
    });
  });

  it('rejects a relative path with BAD_REQUEST', async () => {
    await client.connect();
    await expect(client.request('stat', { path: 'relative/path' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });

  it('writeFile rejects NUL content with OPERATION_FAILED', async () => {
    await client.connect();
    await expect(
      client.request('writeFile', { path: path.join(root, 'nul.txt'), content: 'a\0b' }),
    ).rejects.toMatchObject({
      code: 'OPERATION_FAILED',
      message: expect.stringMatching(/NUL/),
    });
  });
});

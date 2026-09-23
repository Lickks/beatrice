import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { awbUploadSourceFromBufferFile } from '../fsBridge';

async function readAll(iterable: AsyncIterable<Uint8Array | string>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of iterable) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

describe('awbUploadSourceFromBufferFile', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await fs.rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('streams the real file off disk and can be reopened for a retry', async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'awb-src-'));
    const file = path.join(dir, 'a.txt');
    await fs.writeFile(file, 'hello');
    const source = awbUploadSourceFromBufferFile(file, 5);
    expect(await readAll(source.openStream())).toBe('hello');
    expect(await readAll(source.openStream())).toBe('hello');
  });
});

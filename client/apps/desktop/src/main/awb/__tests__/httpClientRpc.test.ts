/**
 * AwbHttpClient.rpc must fail loud on empty/null result so callers never NPE
 * on `.entries` (the @ file scan regression). Uses a real local HTTP server.
 */
import http from 'node:http';
import { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { AwbHttpClient, AwbHttpError } from '../httpClient.js';

function listen(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(handler);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe('AwbHttpClient.rpc (node direct)', () => {
  let server: http.Server | null = null;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((r) => server!.close(() => r()));
      server = null;
    }
  });

  it('returns result payload on success', async () => {
    const started = await listen((req, res) => {
      expect(req.headers.authorization).toBe('Bearer token');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          result: { path: '', entries: [{ name: 'a.ts', type: 'file', size: 1, mtime: 1 }] },
        }),
      );
    });
    server = started.server;
    const client = new AwbHttpClient(started.baseUrl, 'token');
    const res = await client.rpc<{ entries: unknown[] }>('fs_list', {
      workspace: 'default',
      path: '',
    });
    expect(res.entries).toHaveLength(1);
  });

  it('throws empty_result when result is null', async () => {
    const started = await listen((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: null }));
    });
    server = started.server;
    const client = new AwbHttpClient(started.baseUrl, 'token');
    await expect(client.rpc('fs_list', { workspace: 'default' })).rejects.toMatchObject({
      name: 'AwbHttpError',
      code: 'empty_result',
    } satisfies Partial<AwbHttpError>);
  });

  it('throws empty_result when result is missing', async () => {
    const started = await listen((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({}));
    });
    server = started.server;
    const client = new AwbHttpClient(started.baseUrl, 'token');
    await expect(client.rpc('fs_list')).rejects.toMatchObject({ code: 'empty_result' });
  });

  it('throws rpc_error on server error body', async () => {
    const started = await listen((_req, res) => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'workspace not found', code: 'not_found' }));
    });
    server = started.server;
    const client = new AwbHttpClient(started.baseUrl, 'token');
    await expect(client.rpc('fs_list')).rejects.toMatchObject({
      code: 'not_found',
      message: 'workspace not found',
    });
  });
});

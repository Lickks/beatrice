// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';

type FilePermission = () => { token: string };

const mocks = vi.hoisted(() => ({
  getPath: vi.fn(),
  onQuit: vi.fn<(_event: string, quit: () => void) => void>(),
  request: vi.fn(),
  upload: vi.fn<(permission: FilePermission) => Promise<string[]>>(),
}));

vi.mock('electron', () => ({ app: { getPath: mocks.getPath, once: mocks.onQuit } }));
vi.mock('../../appSessionState.js', () => ({ isAppSessionBoundaryPending: () => false }));
vi.mock('../../awb/controlPlane.js', () => ({ captureAwbAccount: () => () => ({}) }));
vi.mock('../../awb/store.js', () => ({
  readAwbSessionCredentials: () => ({}),
  onAwbSessionCredentialsChanged: () => () => {},
}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('../../maker-host/runtime-configs.js', () => ({ getRipgrepBinaryPath: vi.fn() }));
vi.mock('../teamHttp.js', () => ({
  setDesktopHostDeviceKey: vi.fn(),
  teamDesktopHostRequest: mocks.request,
  TeamHttpError: Error,
}));
vi.mock('../../mcp-integrations/host-transfer.js', () => ({
  createEmployeeHostFiles: (authorize: FilePermission) => ({ authorize }),
}));
vi.mock('../../mcp-integrations/host-exec.js', async () => {
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  return {
    createHostExecMcpServer: ({ serverFiles }: { serverFiles: { authorize: FilePermission } }) => {
      const server = new McpServer({ name: 'host-test', version: '1.0.0' });
      server.tool('host_upload', async () => ({
        content: [{ type: 'text', text: (await mocks.upload(serverFiles.authorize)).join(',') }],
      }));
      server.tool('host_download', async () => ({
        content: [{ type: 'text', text: serverFiles.authorize().token }],
      }));
      return server;
    },
  };
});

import { startTeamDesktopHost } from '../desktopHost.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

it('keeps concurrent file grants isolated within the same run', async () => {
  const profile = await mkdtemp(path.join(tmpdir(), 'beatrice-team-host-'));
  const started = deferred<void>();
  const release = deferred<void>();
  const results = { upload: deferred<unknown>(), download: deferred<unknown>() };
  let polls = 0;
  mocks.getPath.mockReturnValue(profile);
  mocks.upload.mockImplementation(async (authorize) => {
    const before = authorize().token;
    started.resolve();
    await release.promise;
    return [before, authorize().token];
  });
  mocks.request.mockImplementation(async (route: string, payload: unknown, signal: AbortSignal) => {
    if (route === 'poll') {
      polls += 1;
      if (polls === 1) return { id: 'upload', runId: 'same-run', method: 'tools/call', params: { name: 'host_upload' } };
      if (polls === 2) {
        await started.promise;
        return { id: 'download', runId: 'same-run', method: 'tools/call', params: { name: 'host_download' } };
      }
      signal.throwIfAborted();
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
    if (route.endsWith('/prepare')) return { url: 'http://node.test', token: route.split('/')[0] };
    if (route === 'upload/result') results.upload.resolve(payload);
    else if (route === 'download/result') results.download.resolve(payload);
    else throw new Error(`Unexpected request: ${route}`);
    return null;
  });

  try {
    startTeamDesktopHost(() => true);
    await expect(results.download.promise).resolves.toMatchObject({ result: { content: [{ text: 'download' }] } });
    release.resolve();
    await expect(results.upload.promise).resolves.toMatchObject({ result: { content: [{ text: 'upload,upload' }] } });
  } finally {
    release.resolve();
    mocks.onQuit.mock.calls[0]?.[1]();
    await rm(profile, { recursive: true, force: true });
  }
});

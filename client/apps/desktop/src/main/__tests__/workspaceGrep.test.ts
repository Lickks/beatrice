/**
 * Content search over Beatrice Server workspaces — both project kinds.
 *
 * `awb://` searches on the Server (`fs_grep`, spans included); `ssh://` searches
 * on the remote host (`ssh_fs_grep`, whole lines only, so spans are located
 * here). Both must work: an SSH project is an AWB-backed project too.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { rpcMock } = vi.hoisted(() => ({ rpcMock: vi.fn() }));

vi.mock('../awb/httpClient', () => ({
  AwbHttpClient: class {
    rpc = rpcMock;
  },
  AwbHttpError: class AwbHttpError extends Error {
    code: string;
    constructor(message: string, code = 'unknown') {
      super(message);
      this.code = code;
    }
  },
}));

vi.mock('../awb/store', () => ({
  readAwbSessionCredentials: () => ({
    serverUrl: 'http://127.0.0.1:8788',
    accessToken: 'tok',
    operator: 'bob',
    displayName: 'Bob',
  }),
}));

import { awbGrep } from '../awb/fsBridge';
import { sshGrep } from '../awb/sshFsBridge';

const OPTS = { caseSensitive: false, maxMatches: 200 };

describe('awbGrep (awb:// workspace)', () => {
  beforeEach(() => {
    rpcMock.mockReset();
  });

  function respond(payload: unknown): void {
    rpcMock.mockImplementation(async (method: string) => {
      if (method === 'workspace_list') return { workspaces: [{ name: 'proj' }] };
      if (method === 'fs_grep') return payload;
      throw new Error(`unexpected rpc ${method}`);
    });
  }

  it('forwards the query and returns matches with the Server spans', async () => {
    respond({
      matches: [
        {
          relPath: 'src/app.ts',
          lineNumber: 12,
          lineText: "const needle = 1",
          submatches: [{ start: 6, end: 12 }],
        },
      ],
      truncated: false,
    });

    const res = await awbGrep('awb://proj', 'needle', OPTS);

    expect(rpcMock).toHaveBeenCalledWith('fs_grep', {
      workspace: 'proj',
      path: '',
      pattern: 'needle',
      case_sensitive: false,
      max_matches: 200,
    });
    expect(res.matches).toEqual([
      {
        relPath: 'src/app.ts',
        lineNumber: 12,
        lineText: 'const needle = 1',
        submatches: [{ start: 6, end: 12 }],
      },
    ]);
    expect(res.truncated).toBe(false);
  });

  it('strips the worktree prefix so paths match the file tree', async () => {
    respond({ matches: [{ relPath: 'wt/src/app.ts', lineNumber: 1, lineText: 'x' }] });
    const res = await awbGrep('awb://proj/wt', 'x', OPTS);
    expect(res.matches[0].relPath).toBe('src/app.ts');
  });

  it('drops rows with no path or line number', async () => {
    respond({
      matches: [
        { relPath: '', lineNumber: 3, lineText: 'x' },
        { relPath: 'a.ts', lineNumber: 0, lineText: 'x' },
        { relPath: 'a.ts', lineNumber: 3, lineText: 'x' },
      ],
    });
    const res = await awbGrep('awb://proj', 'x', OPTS);
    expect(res.matches).toHaveLength(1);
  });

  it('reports truncation when the cap is reached locally', async () => {
    respond({
      matches: [
        { relPath: 'a.ts', lineNumber: 1, lineText: 'x' },
        { relPath: 'b.ts', lineNumber: 1, lineText: 'x' },
      ],
      truncated: false,
    });
    const res = await awbGrep('awb://proj', 'x', { caseSensitive: false, maxMatches: 1 });
    expect(res.matches).toHaveLength(1);
    expect(res.truncated).toBe(true);
  });
});

describe('sshGrep (ssh:// project)', () => {
  beforeEach(() => {
    rpcMock.mockReset();
  });

  function respond(payload: unknown): void {
    rpcMock.mockImplementation(async (method: string) => {
      if (method === 'ssh_fs_grep') return payload;
      throw new Error(`unexpected rpc ${method}`);
    });
  }

  it('parses grep output lines and locates the hit inside them', async () => {
    respond({ matches: ['./src/app.ts:12:const needle = 1'], truncated: false });

    const res = await sshGrep('ssh://web-1/srv/app', 'needle', { ...OPTS, caseSensitive: true });

    expect(rpcMock).toHaveBeenCalledWith('ssh_fs_grep', {
      host: 'web-1',
      path: '/srv/app',
      pattern: 'needle',
      max_matches: 200,
    });
    expect(res.matches).toEqual([
      {
        relPath: 'src/app.ts',
        lineNumber: 12,
        lineText: 'const needle = 1',
        submatches: [{ start: 6, end: 12 }],
      },
    ]);
  });

  it('keeps colons that belong to the matched text', async () => {
    respond({ matches: ['./a.ts:3:const url = "http://x"'] });
    const [m] = await sshGrep('ssh://web-1/srv/app', 'http', OPTS).then((r) => r.matches);
    expect(m.lineText).toBe('const url = "http://x"');
    expect(m.lineNumber).toBe(3);
  });

  it('folds letters into character classes when case-insensitive', async () => {
    respond({ matches: [] });
    await sshGrep('ssh://web-1/srv/app', 'a1b', OPTS);
    expect(rpcMock.mock.calls[0][1]).toMatchObject({ pattern: '[aA]1[bB]' });
  });

  it('highlights case-insensitive hits and counts spans in UTF-8 bytes', async () => {
    respond({ matches: ['./a.ts:1:中文Needle'] });
    const [m] = await sshGrep('ssh://web-1/srv/app', 'needle', OPTS).then((r) => r.matches);
    // 中文 is 6 bytes; a character index would say 2.
    expect(m.submatches).toEqual([{ start: 6, end: 12 }]);
  });

  it('keeps a match whose spans cannot be located (regex query)', async () => {
    respond({ matches: ['./a.ts:1:value = 42'] });
    const [m] = await sshGrep('ssh://web-1/srv/app', '[0-9]+', {
      ...OPTS,
      caseSensitive: true,
    }).then((r) => r.matches);
    expect(m.lineText).toBe('value = 42');
    expect(m.submatches).toEqual([]);
  });

  it('ignores unparseable lines', async () => {
    respond({ matches: ['', 'no-colons', './a.ts:notanumber:x'] });
    const res = await sshGrep('ssh://web-1/srv/app', 'x', OPTS);
    expect(res.matches).toEqual([]);
  });
});

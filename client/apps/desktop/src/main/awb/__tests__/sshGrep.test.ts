/**
 * SSH grep result parsing — `parseGrepLine` reads the remote `rg`/`grep -n`
 * output as plain "path:line:text" text, no structured framing. A path can
 * legally contain colons (a timestamp-named log/backup file, say), which can
 * put a colon-digits-colon run in the path before the real line-number
 * delimiter. The parser must not drop those matches outright.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.fn(async (_method: string, _params: Record<string, unknown>) => ({}) as unknown);

vi.mock('../fsBridge.js', () => ({
  getAwbClientOrThrow: () => ({ rpc }),
  scanResourcesWithCache: vi.fn(),
}));

const { parseGrepLine, sshGrep } = await import('../sshFsBridge.js');

beforeEach(() => {
  rpc.mockReset();
});

describe('parseGrepLine', () => {
  it('parses the ordinary "path:line:text" shape', () => {
    expect(parseGrepLine('./src/app.ts:12:const x = 1')).toEqual({
      relPath: 'src/app.ts',
      lineNumber: 12,
      text: 'const x = 1',
    });
  });

  it('does not drop a match whose filename has an embedded colon-digits-colon run before the real delimiter', () => {
    // Before the fix, the first colon pair here is ":00:" (from the
    // zero-padded timestamp), which parses as line 0 and gets rejected —
    // the match vanishes from the results with no indication why.
    expect(parseGrepLine('./logs/2024-01-01T10:00:00.log:5:x')).toEqual({
      relPath: 'logs/2024-01-01T10:00:00.log',
      lineNumber: 5,
      text: 'x',
    });
  });

  it('still returns null for a line with no parseable line number anywhere', () => {
    expect(parseGrepLine('not a grep line at all')).toBeNull();
    expect(parseGrepLine('')).toBeNull();
  });

  it('returns null when the only colon pair is non-numeric', () => {
    expect(parseGrepLine('README.md:notanumber')).toBeNull();
  });
});

describe('sshGrep', () => {
  it('surfaces a match from a timestamp-named file instead of silently dropping it', async () => {
    rpc.mockImplementationOnce(async () => ({
      matches: ['./logs/2024-01-01T10:00:00.log:5:hello world'],
      truncated: false,
    }));

    const result = await sshGrep('ssh://web-1/srv/app', 'hello', {
      caseSensitive: true,
      maxMatches: 100,
    });

    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]).toMatchObject({
      relPath: 'logs/2024-01-01T10:00:00.log',
      lineNumber: 5,
      lineText: 'hello world',
    });
  });
});

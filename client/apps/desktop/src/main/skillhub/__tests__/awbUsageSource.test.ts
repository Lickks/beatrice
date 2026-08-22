import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * AWB 样本来源：统计必须读 Server operator 的 claude-home，而不是桌面本机
 * `~/.claude`（AWB 会话跑在容器里，本机那份是空的）。
 */

const listTranscripts = vi.fn();
const readTranscriptChunk = vi.fn();

vi.mock('../../awb/fsBridge.js', () => ({
  awbListTranscripts: (...args: unknown[]) => listTranscripts(...args),
  awbReadTranscriptChunk: (...args: unknown[]) => readTranscriptChunk(...args),
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ warn: () => {}, info: () => {}, error: () => {}, debug: () => {} }),
}));

const nowMs = Date.UTC(2026, 5, 22, 12);

let awbTranscriptProvider: typeof import('../awbUsageSource')['awbTranscriptProvider'];
let resetAwbTranscriptStatCache: typeof import('../awbUsageSource')['resetAwbTranscriptStatCache'];

beforeEach(async () => {
  vi.resetModules();
  listTranscripts.mockReset();
  readTranscriptChunk.mockReset();
  const mod = await import('../awbUsageSource');
  awbTranscriptProvider = mod.awbTranscriptProvider;
  resetAwbTranscriptStatCache = mod.resetAwbTranscriptStatCache;
  resetAwbTranscriptStatCache();
});

afterEach(() => {
  resetAwbTranscriptStatCache();
});

describe('awbTranscriptProvider.discover', () => {
  it('maps server transcripts to claude-code sources with stable subagent ids', async () => {
    listTranscripts.mockResolvedValue({
      files: [
        { path: '/home/op/.xdt-server/v1/claude-home/projects/-repo/sess-a.jsonl', sizeBytes: 10, mtimeMs: nowMs },
        {
          path: '/home/op/.xdt-server/v1/claude-home/projects/-repo/sess-a/subagents/agent-a.jsonl',
          sizeBytes: 5,
          mtimeMs: nowMs - 1000,
        },
      ],
      truncated: false,
    });

    const result = await awbTranscriptProvider.discover({ nowMs });

    expect(result.hadDiscoveryFailure).toBe(false);
    expect(result.sources.map((s) => s.agentKind)).toEqual(['claude-code', 'claude-code']);
    expect(result.sources[0].sdkSessionId).toBe('sess-a');
    expect(result.sources[0].sessionId).toBe('claude-sess-a');
    // 子代理与父会话同名，必须靠路径 hash 后缀区分，否则两份记录会互相覆盖。
    expect(result.sources[1].sdkSessionId).toMatch(/^agent-a-[0-9a-f]{12}$/);
  });

  it('parses posix server paths even when the desktop runs on win32', async () => {
    listTranscripts.mockResolvedValue({
      files: [{ path: '/home/op/.xdt-server/v1/claude-home/projects/-repo/sess-b.jsonl', sizeBytes: 1, mtimeMs: nowMs }],
      truncated: false,
    });

    const result = await awbTranscriptProvider.discover({ nowMs, platform: 'win32' });

    expect(result.sources[0].sdkSessionId).toBe('sess-b');
  });

  it('reports a discovery failure instead of throwing when the server is unreachable', async () => {
    listTranscripts.mockRejectedValue(new Error('AWB session not configured'));

    const result = await awbTranscriptProvider.discover({ nowMs });

    // 不能把「拿不到样本」变成异常：已入库的统计要照常展示，也不能触发过期清理。
    expect(result).toEqual({ sources: [], hadDiscoveryFailure: true });
  });

  it('only asks the server for transcripts inside the 30-day window', async () => {
    listTranscripts.mockResolvedValue({ files: [], truncated: false });

    await awbTranscriptProvider.discover({ nowMs });

    const sinceMs = listTranscripts.mock.calls[0][0].sinceMs as number;
    expect(sinceMs).toBeGreaterThan(0);
    expect(sinceMs).toBeLessThan(nowMs);
  });
});

describe('awbTranscriptProvider.readTranscriptFile', () => {
  it('concatenates chunks until eof', async () => {
    readTranscriptChunk
      .mockResolvedValueOnce({ content: '{"a":1}\n', offset: 0, nextOffset: 8, eof: false, reset: false })
      .mockResolvedValueOnce({ content: '{"a":2}\n', offset: 8, nextOffset: 16, eof: true, reset: false });

    const text = await awbTranscriptProvider.readTranscriptFile('/home/op/x.jsonl');

    expect(text).toBe('{"a":1}\n{"a":2}\n');
    expect(readTranscriptChunk).toHaveBeenNthCalledWith(2, '/home/op/x.jsonl', 8);
  });

  it('drops what it already read when the server reports a rotation', async () => {
    readTranscriptChunk
      .mockResolvedValueOnce({ content: 'stale\n', offset: 0, nextOffset: 6, eof: false, reset: false })
      .mockResolvedValueOnce({ content: 'fresh\n', offset: 0, nextOffset: 6, eof: true, reset: true });

    const text = await awbTranscriptProvider.readTranscriptFile('/home/op/x.jsonl');

    // 轮转后拼接两段会造出一份根本不存在的 transcript,解析结果全是假的。
    expect(text).toBe('fresh\n');
  });

  it('stops when a chunk makes no progress', async () => {
    readTranscriptChunk.mockResolvedValue({
      content: '',
      offset: 4,
      nextOffset: 4,
      eof: false,
      reset: false,
    });

    const text = await awbTranscriptProvider.readTranscriptFile('/home/op/x.jsonl');

    expect(text).toBe('');
    expect(readTranscriptChunk).toHaveBeenCalledTimes(1);
  });

  it('returns empty text when the transcript is gone', async () => {
    readTranscriptChunk.mockResolvedValue(null);

    await expect(awbTranscriptProvider.readTranscriptFile('/home/op/gone.jsonl')).resolves.toBe('');
  });
});

describe('awbTranscriptProvider.statSource', () => {
  it('serves stats from the listing instead of one round trip per file', async () => {
    listTranscripts.mockResolvedValue({
      files: [{ path: '/home/op/a.jsonl', sizeBytes: 12, mtimeMs: nowMs }],
      truncated: false,
    });

    await awbTranscriptProvider.discover({ nowMs });
    const stat = await awbTranscriptProvider.statSource('/home/op/a.jsonl');

    expect(stat).toEqual({ mtimeMs: nowMs, sizeBytes: 12 });
    expect(listTranscripts).toHaveBeenCalledTimes(1);
  });

  it('returns null for a path the server does not know', async () => {
    listTranscripts.mockResolvedValue({ files: [], truncated: false });

    await awbTranscriptProvider.discover({ nowMs });

    await expect(awbTranscriptProvider.statSource('/home/op/missing.jsonl')).resolves.toBeNull();
  });
});

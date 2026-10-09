/**
 * buildAwbCodexUsageReport —— codex done 事件到 AWB 计量上报的判定与字段翻译。
 *
 * 这段逻辑原来内联在 register.ts 的事件处理闭包里,整体包一层 try/catch
 * fire-and-forget:判断条件或字段名写错时的表现是"codex 出字一切正常,但管理端
 * turns 表一条记录都没有"——没有任何报错能提示回来。抠成纯函数后才能在不起
 * AWB Server 的情况下钉住这条判断本身。
 */
import { describe, expect, it } from 'vitest';

import { buildAwbCodexDescendantUsageReports, buildAwbCodexUsageReport } from '../codexUsageReporting.js';

const USAGE = {
  promptTokens: 100,
  completionTokens: 40,
  reasoningTokens: 10,
  cachedTokens: 5,
};

function ctx(overrides: Partial<Parameters<typeof buildAwbCodexUsageReport>[0]> = {}) {
  return {
    isContinuationBoundary: false,
    usage: USAGE,
    sessionId: 'sess-1',
    workDir: 'awb://demo',
    remoteHostId: 'awb',
    sdkSessionId: '11111111-2222-3333-4444-555555555555',
    // A2:codex 与 claude 走同一张 desktopSessionId → sess_* 绑定表,调用方
    // (register.ts)解析好放进来,这里必须透传进 payload。
    awbSessionId: 'sess_binding_9',
    ...overrides,
  };
}

describe('buildAwbCodexUsageReport', () => {
  it('maps codex usage into the AWB report payload for an awb:// session', () => {
    expect(buildAwbCodexUsageReport(ctx())).toEqual({
      desktopSessionId: 'sess-1',
      // threadId 必须报上去:Server 按它写 sessions.resume_id,是 codex 会话冷启动
      // 唯一一份还活着的 resume 标识(本地那份被 attach 的 awb: 绑定盖掉了)。
      sdkSessionId: '11111111-2222-3333-4444-555555555555',
      // A2:绑定的 sess_* 必报,Server 以 session_id 为唯一鉴权关联。
      awbSessionId: 'sess_binding_9',
      inputTokens: 100,
      outputTokens: 40,
      cacheReadTokens: 5,
      cacheCreationTokens: 0,
      totalCostUsd: null,
    });
  });

  it('also reports for an ssh:// project (same Server-backed accounting)', () => {
    const report = buildAwbCodexUsageReport(
      ctx({ workDir: 'ssh://box/srv/app', remoteHostId: 'box' }),
    );
    expect(report).toMatchObject({
      desktopSessionId: 'sess-1',
      inputTokens: 100,
      sdkSessionId: '11111111-2222-3333-4444-555555555555',
    });
  });

  it('carries a null threadId through instead of inventing one', () => {
    expect(buildAwbCodexUsageReport(ctx({ sdkSessionId: undefined }))).toMatchObject({
      sdkSessionId: null,
    });
  });

  it('carries the bound sess_* through (A2: session_id 必报,两引擎对称)', () => {
    // 旧实现不带 awbSessionId 字段 —— 该断言对旧代码必红(mutation 基线)。
    expect(buildAwbCodexUsageReport(ctx({}))).toMatchObject({
      awbSessionId: 'sess_binding_9',
    });
  });

  it('passes a missing binding through as null (入口层再兜底解析)', () => {
    // 与 sdkSessionId 同一口径:缺就是 null,不靠 undefined 键的缺席来表达。
    expect(buildAwbCodexUsageReport(ctx({ awbSessionId: undefined }))).toMatchObject({
      awbSessionId: null,
    });
  });

  it('does not report a continuation boundary (not a product-visible new turn)', () => {
    expect(buildAwbCodexUsageReport(ctx({ isContinuationBoundary: true }))).toBeNull();
  });

  it('does not report when usage is missing or not an object', () => {
    expect(buildAwbCodexUsageReport(ctx({ usage: undefined }))).toBeNull();
    expect(buildAwbCodexUsageReport(ctx({ usage: 'nope' }))).toBeNull();
  });

  it('does not report a purely local (non-remote) codex session', () => {
    expect(
      buildAwbCodexUsageReport(ctx({ workDir: '/home/dev/project', remoteHostId: null })),
    ).toBeNull();
  });

  it('does not report a remote session that is not AWB-backed', () => {
    // remoteHostId 非空但既不是 'awb' 也拼不出 ssh:// 项目 cwd —— 不是 Server 账本。
    expect(
      buildAwbCodexUsageReport(ctx({ workDir: 'relative/not-ssh', remoteHostId: 'device-1' })),
    ).toBeNull();
  });
});

describe('buildAwbCodexDescendantUsageReports', () => {
  const base = { sessionId: 'sess-1', workDir: 'ssh://host/dir', remoteHostId: 'awb', sdkSessionId: null };

  it('reports each subagent model bucket, even on a continuation boundary of the main turn', () => {
    expect(
      buildAwbCodexDescendantUsageReports(base, [
        { model: 'gpt-5.6-terra', promptTokens: 200, completionTokens: 120, cachedTokens: 500, cacheCreationTokens: 0 },
        { model: null, promptTokens: 7, completionTokens: 3, cachedTokens: 0, cacheCreationTokens: 0 },
      ]),
    ).toEqual([
      expect.objectContaining({ model: 'gpt-5.6-terra', inputTokens: 200, outputTokens: 120, cacheReadTokens: 500 }),
      expect.objectContaining({ model: null, inputTokens: 7, outputTokens: 3, cacheReadTokens: 0 }),
    ]);
  });

  it('reports nothing for missing payloads or local (non-AWB) sessions', () => {
    expect(buildAwbCodexDescendantUsageReports(base, undefined)).toEqual([]);
    expect(
      buildAwbCodexDescendantUsageReports({ ...base, workDir: '/local', remoteHostId: null }, [
        { model: 'm', promptTokens: 1, completionTokens: 1, cachedTokens: 0, cacheCreationTokens: 0 },
      ]),
    ).toEqual([]);
  });
});

/**
 * 补报 `unreported_usage`:进程被关掉 / 一轮没正常收尾时那段用量,按同一产品轮
 * 报给 Server。漏报的后果是员工额度少扣、平台账少记,两者都不会报错。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentEvent } from '@cindy/maker-core';

const reportAwbTurnUsage = vi.hoisted(() => vi.fn());

vi.mock('../usageReport.js', () => ({
  reportAwbTurnUsage,
  isReportableClaudeSessionId: (value: unknown) =>
    typeof value === 'string' && !value.startsWith('awb:') && value.trim().length > 0,
}));
vi.mock('../chatTransport.js', () => ({
  decodeAwbSdkSessionId: (value: string | null | undefined) =>
    typeof value === 'string' && value.startsWith('awb:') ? value.slice(4) : null,
}));

const { reportUnreportedUsage } = await import('../unreportedUsageReport.js');
const { takeAwbUsageTurnGroup } = await import('../usageTurnGroup.js');

function unreported(rows: unknown[], source: 'claude-code' | 'codex' = 'claude-code'): AgentEvent {
  return {
    type: 'unreported_usage',
    data: { reason: 'claude_query_ended', rows },
    source,
    turnScope: 'background',
  } as AgentEvent;
}

const row = {
  model: 'claude-opus-5-5',
  inputTokens: 11,
  outputTokens: 27,
  cacheReadTokens: 300,
  cacheCreateTokens: 40,
};

describe('reportUnreportedUsage', () => {
  beforeEach(() => reportAwbTurnUsage.mockReset());

  it('AWB 会话按模型逐条补报,挂到刚收尾的那一轮的分组号上', () => {
    const group = takeAwbUsageTurnGroup('desk-1', false);
    reportUnreportedUsage(
      { id: 'desk-1', workDir: 'awb://ws', remoteHostId: 'awb', sdkSessionId: 'sdk-uuid-1' },
      unreported([row, { ...row, model: 'claude-haiku-4-5', outputTokens: 3 }]),
    );

    expect(reportAwbTurnUsage).toHaveBeenCalledTimes(2);
    expect(reportAwbTurnUsage).toHaveBeenNthCalledWith(1, {
      desktopSessionId: 'desk-1',
      sdkSessionId: 'sdk-uuid-1',
      awbSessionId: null,
      inputTokens: 11,
      outputTokens: 27,
      cacheReadTokens: 300,
      cacheCreationTokens: 40,
      totalCostUsd: null,
      model: 'claude-opus-5-5',
      turnGroup: group,
    });
    expect(reportAwbTurnUsage.mock.calls[1]![0]).toMatchObject({ model: 'claude-haiku-4-5', turnGroup: group });
  });

  it('ssh:// 项目同样补报,Codex 来源走同一条', () => {
    reportUnreportedUsage(
      { id: 'desk-ssh', workDir: 'ssh://box/repo', remoteHostId: 'box', sdkSessionId: 'thread-1' },
      unreported([row], 'codex'),
    );
    expect(reportAwbTurnUsage).toHaveBeenCalledTimes(1);
    expect(reportAwbTurnUsage.mock.calls[0]![0]).toMatchObject({ desktopSessionId: 'desk-ssh', sdkSessionId: 'thread-1' });
  });

  it('绑定标记只当 sess 号用,不当 resume id', () => {
    reportUnreportedUsage(
      { id: 'desk-2', workDir: 'awb://ws', remoteHostId: 'awb', sdkSessionId: 'awb:sess_abc' },
      unreported([row]),
    );
    expect(reportAwbTurnUsage.mock.calls[0]![0]).toMatchObject({ sdkSessionId: null, awbSessionId: 'sess_abc' });
  });

  it('DeepSeek 的 input 已含命中,与 done 上报同口径减掉', () => {
    reportUnreportedUsage(
      { id: 'desk-3', workDir: 'awb://ws', remoteHostId: 'awb', sdkSessionId: 'sdk-3' },
      unreported([{ ...row, model: 'deepseek-v4', inputTokens: 500, cacheReadTokens: 300 }]),
    );
    expect(reportAwbTurnUsage.mock.calls[0]![0]).toMatchObject({ inputTokens: 200, cacheReadTokens: 300 });
  });

  it('不是 Server 上跑的会话、或没有行时不报', () => {
    reportUnreportedUsage({ id: 'desk-local', workDir: '/home/me/repo', remoteHostId: null }, unreported([row]));
    reportUnreportedUsage({ id: 'desk-4', workDir: 'awb://ws', remoteHostId: 'awb' }, unreported([]));
    expect(reportAwbTurnUsage).not.toHaveBeenCalled();
  });
});

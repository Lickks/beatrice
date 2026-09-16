import { describe, expect, it } from 'vitest';
import type { SubagentRun } from '@cindy/maker-shared/subagent-workspace';

import { runTitle } from '../subagentFormat';

function run(overrides: Partial<SubagentRun>): SubagentRun {
  return {
    id: 'run-1',
    parentSessionId: 's1',
    provider: 'codex',
    logicalAgentId: 'spawn-1',
    identityAliases: [],
    providerRunIds: [],
    status: 'completed',
    capabilities: {},
    startedAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

describe('runTitle', () => {
  it('renders a Codex agent path as the same short name the Codex client shows', () => {
    // 列表行的标题与内联卡共用同一归一化:否则右侧栏仍显示 /root/count_top_files,
    // 而同一个子代理在聊天流里已经叫「Count top files」。
    expect(runTitle(run({ title: '/root/count_top_files' }), 'Untitled')).toBe('Count top files');
  });

  it('falls back to the task description when the Codex title is a collab tool name', () => {
    // V1 的 title 是工具名,读不出名字 → 退到任务说明,而不是显示 spawnAgent。
    expect(
      runTitle(run({ title: 'spawnAgent', description: 'Count the .txt files' }), 'Untitled'),
    ).toBe('Count the .txt files');
  });

  it('leaves Claude run titles untouched', () => {
    expect(
      runTitle(run({ provider: 'claude-code', title: 'Audit scratch files' }), 'Untitled'),
    ).toBe('Audit scratch files');
  });

  it('uses the description, then the caller fallback, when there is no title', () => {
    expect(runTitle(run({ title: undefined, description: 'From description' }), 'Untitled'))
      .toBe('From description');
    expect(runTitle(run({ title: undefined, description: undefined }), 'Untitled'))
      .toBe('Untitled');
    // 标题是空白的 Codex 路径 → 归一化读不出名字,继续退到 description。
    expect(runTitle(run({ title: '/root', description: 'From description' }), 'Untitled'))
      .toBe('From description');
  });
});

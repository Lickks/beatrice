// Modified by the Beatrice project.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import '@/i18n';
import i18n from '@/i18n';
import { localizeAgentStatus } from '@/features/cc-agent/lib/localizeAgentStatus';

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
});

afterEach(async () => {
  await i18n.changeLanguage('en');
});

describe('localizeAgentStatus', () => {
  it('localizes Cindy-owned static status labels', () => {
    expect(localizeAgentStatus('Thinking...', i18n.t)).toBe('正在思考…');
    expect(localizeAgentStatus('Editing files...', i18n.t)).toBe('正在编辑文件…');
    expect(localizeAgentStatus('Working', i18n.t)).toBe('正在工作…');
    expect(localizeAgentStatus('Continuing…', i18n.t)).toBe('继续中…');
    expect(localizeAgentStatus('Running', i18n.t)).toBe('运行中…');
    expect(localizeAgentStatus('Spawning agent...', i18n.t)).toBe('正在启动 Subagent…');
    expect(localizeAgentStatus('Done', i18n.t)).toBe('已完成');
  });

  it.each([
    ['zh-CN', '正在压缩上下文…'],
    ['zh-TW', '正在壓縮上下文…'],
    ['en', 'Compacting context…'],
    ['ja', 'コンテキストを圧縮中…'],
    ['ko', '컨텍스트 압축 중…'],
  ])('localizes the initial and subsequent compaction statuses in %s', (locale, expected) => {
    const t = i18n.getFixedT(locale);
    expect(localizeAgentStatus('Compacting context…', t)).toBe(expected);
    expect(localizeAgentStatus('Compacting...', t)).toBe(expected);
    expect(localizeAgentStatus('Done', t)).toBe(t('ccAgent.agentStatus.done'));
  });

  it('keeps the command or tool name while localizing the running suffix', () => {
    expect(localizeAgentStatus('powershell running...', i18n.t)).toBe('powershell 运行中…');
  });

  it('shows only the humanized tool name for MCP tools from both engines', () => {
    expect(localizeAgentStatus('mcp__beatrice_host__host_exec running...', i18n.t)).toBe(
      'host exec 运行中…',
    );
    expect(localizeAgentStatus('mcp:beatrice_ssh:ssh_exec running...', i18n.t)).toBe(
      'ssh exec 运行中…',
    );
    expect(localizeAgentStatus('Bash running...', i18n.t)).toBe('Bash 运行中…');
    expect(localizeAgentStatus('my_script running...', i18n.t)).toBe('my_script 运行中…');
  });

  it('localizes Cindy-owned turn-start phrases without changing the user name', () => {
    expect(localizeAgentStatus('Just Wait ...', i18n.t)).toBe('请稍候…');
    expect(localizeAgentStatus('Nice day, Alice!', i18n.t)).toBe('正在处理，Alice');
    expect(localizeAgentStatus('Working on it, Alice', i18n.t)).toBe('正在处理，Alice');
    expect(localizeAgentStatus('Alice,试试 /issue 给我们提反馈或建议', i18n.t)).toBe(
      'Alice，试试用 /issue 给我们提反馈或建议',
    );
  });

  it('preserves arbitrary vendor status text verbatim', () => {
    expect(localizeAgentStatus('Still running', i18n.t)).toBe('Still running');
    expect(localizeAgentStatus('Compacting external records…', i18n.t)).toBe('Compacting external records…');
    expect(localizeAgentStatus('正在检查测试', i18n.t)).toBe('正在检查测试');
  });
});

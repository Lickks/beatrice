// @vitest-environment jsdom
//
// Codex 子代理卡的「任务原文」补读。
//
// Codex 的 Multi-Agent V2 协议面只有 agentPath / agentThreadId,任务说明不在里面 ——
// 它落在 Server 上的子线程 rollout,右栏详情页已有一条读它的链路。行内卡片复用同一条,
// 让展开区与 Claude 卡一样显示任务原文(而不是空的、也不是启动回执)。

import { render, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/hooks/useExpandedBlockMemory', () => ({
  // 展开,才能读到展开区正文。
  useExpandedBlockMemory: () => ({ expanded: true, setExpanded: vi.fn() }),
}));

vi.mock('@/lib/makerTransport', () => ({
  getWorkflowProgressFor: vi.fn(async () => null),
  isRemoteSessionSticky: () => false,
}));

vi.mock('@/features/right-sidebar/lib/openBackgroundTasksTab', () => ({
  openBackgroundTasksTab: vi.fn(),
}));

vi.mock('@/features/right-sidebar/plugins/background-tasks/listSessionTasks', () => ({
  extractWorkflowTaskId: () => undefined,
}));

vi.mock('@/features/right-sidebar/plugins/background-tasks/WorkflowAgentStrip', () => ({
  WorkflowAgentStrip: () => null,
}));

vi.mock('@/features/cc-agent/embeddedSessionNavigation', () => ({
  useSidebarPanelReachable: () => false,
}));

vi.mock('@/components/ui/collapse', () => ({
  Collapse: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock('@/lib/modelShortLabel', () => ({
  formatModelShortLabel: (model?: string | null) => model ?? undefined,
}));

import { AgentTaskCard, __resetCodexAssignmentCacheForTests } from '../AgentTaskCard';
import type { ChatMessage } from '@/hooks/useCCAgentChat';

const detailMock = vi.fn();

function codexSpawnToolCall(): ChatMessage {
  return {
    clientId: 'c1',
    role: 'tool_use',
    content: '',
    toolUseId: 'spawn-1',
    toolName: 'collab:spawn',
    // 与真实 V2 一致:没有 prompt / description,只有寻址名。
    toolInput: { name: '/root/probe_beta', agentThreadId: 't-2' },
  } as unknown as ChatMessage;
}

describe('AgentTaskCard codex assignment backfill', () => {
  beforeEach(() => {
    detailMock.mockReset();
    // 补读结果按 sessionId+taskId 在模块级共享,用例之间必须从冷态开始 ——
    // 否则前一个用例的正结果会把后一个用例的卡喂饱。
    __resetCodexAssignmentCacheForTests();
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      localDb: { subagentRuns: { detail: detailMock } },
    };
  });

  it('renders the assignment read back from the child rollout', async () => {
    detailMock.mockResolvedValue({
      supported: true,
      run: { id: 'spawn-1', description: '这是一次连通性测试任务，不要修改任何文件。' },
    });

    const { container } = render(
      <AgentTaskCard toolCall={codexSpawnToolCall()} result="/root/probe_beta" sessionId="session-1" />,
    );

    await waitFor(() => {
      expect(container.textContent ?? '').toContain('这是一次连通性测试任务');
    });
    // 补读走的是详情页同一条数据源,判据用 provider='codex' + taskId 别名。
    expect(detailMock).toHaveBeenCalledWith({
      sessionId: 'session-1',
      provider: 'codex',
      runIdOrAlias: 'spawn-1',
    });
  });

  it('leaves the region empty when the rollout cannot be read', async () => {
    // 本地非 AWB 的 codex 会话读不到 rollout:退化成本来就没有,不猜、不报错,也不把
    // agentPath 或启动回执当正文顶上。
    detailMock.mockResolvedValue({ supported: true, run: { id: 'spawn-1' } });

    const { container } = render(
      <AgentTaskCard toolCall={codexSpawnToolCall()} result="/root/probe_beta" sessionId="session-1" />,
    );

    await waitFor(() => expect(detailMock).toHaveBeenCalled());
    const text = container.textContent ?? '';
    expect(text).not.toContain('这是一次连通性测试任务');
    expect(text).not.toContain('/root/probe_beta');
    expect(text).not.toContain('chat.agentTask.subagentStarted');
  });

  it('does not read when the card already carries the assignment', () => {
    // V1 富卡直接把 prompt 放进 spawn 参数:已有任务原文就不该再发一次请求。
    const toolCall = codexSpawnToolCall();
    (toolCall as unknown as { toolInput: Record<string, unknown> }).toolInput = {
      name: '/root/probe_beta',
      prompt: 'inline prompt from the rich card',
    };

    const { container } = render(
      <AgentTaskCard toolCall={toolCall} result="/root/probe_beta" sessionId="session-1" />,
    );

    expect(container.textContent ?? '').toContain('inline prompt from the rich card');
    expect(detailMock).not.toHaveBeenCalled();
  });

  it('does not read for a claude-code card, which always carries its own prompt', () => {
    const claudeToolCall = {
      clientId: 'c2',
      role: 'tool_use',
      content: '',
      toolUseId: 'toolu_1',
      toolName: 'Agent',
      toolInput: { description: 'Inspect files', prompt: 'Reply with the single word: alpha' },
    } as unknown as ChatMessage;

    const { container } = render(
      <AgentTaskCard toolCall={claudeToolCall} result="beta" sessionId="session-1" />,
    );

    expect(container.textContent ?? '').toContain('Reply with the single word: alpha');
    expect(detailMock).not.toHaveBeenCalled();
  });
});

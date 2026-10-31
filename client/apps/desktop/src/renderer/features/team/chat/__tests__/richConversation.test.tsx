// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTeamEngineAdapter } from '@cindy/maker-core';
import { createInitialState, reduceConversationEvent, type ChatMessage } from '@/lib/makerChatStore';
import { MessageStream, type ConversationStreamContract } from '@/components/chat/MessageStream';
import { AgentActionRow } from '@/components/chat/AgentActionRow';
import { TeamConversationMedia } from '../TeamConversationMedia';
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }), initReactI18next: { type: '3rdParty', init: () => {} } }));
vi.mock('@/hooks/useStableTranslation', () => ({ useStableTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/chat/ToolPayloadLightbox', () => ({ ToolPayloadLightbox: ({ payload, allowRevealFile }: { payload: unknown; allowRevealFile?: boolean }) => <div data-testid="diff" data-allow-reveal={String(allowRevealFile)}>{JSON.stringify(payload)}</div> }));
afterEach(cleanup);
const display: ConversationStreamContract = {
  renderMessage: (message) => <div>{message.content}</div>, renderThinking: (message) => <div>{message.content}</div>,
  renderTool: (message, result) => <AgentActionRow message={message} toolResult={result} conversation={{ renderContent: (text) => <div>{text}</div>, renderMedia: (url, kind) => <TeamConversationMedia chatId="chat" url={url} kind={kind} />, onOpenFile: vi.fn() }} />,
  renderMedia: (url, kind) => <TeamConversationMedia chatId="chat" url={url} kind={kind} />,
};
function show(messages: ChatMessage[]) { return render(<MessageStream workingDir="" historyLoaded messages={messages} conversation={display} />); }

describe('Team shared rich stream', () => {
  it('uses the real Codex translator and reducer for file diffs and plan cards', () => {
    const adapter = createTeamEngineAdapter();
    adapter.start({ run_id: 'r', generation: 'g', engine: 'codex' });
    const events = [
      ...adapter.accept({ run_id: 'r', generation: 'g', engine: 'codex', direction: 'inbound', event: { method: 'item/completed', params: { threadId: 'th', turnId: 'turn', item: { type: 'fileChange', id: 'file', changes: [{ path: 'a.ts', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-old\n+new' }], status: 'completed' } } } }),
      ...adapter.accept({ run_id: 'r', generation: 'g', engine: 'codex', direction: 'inbound', event: { method: 'turn/plan/updated', params: { threadId: 'th', turnId: 'turn', plan: [{ step: 'Read source', status: 'completed' }, { step: 'Validate change', status: 'inProgress' }] } } }),
    ];
    expect(events.some((event) => event.type === 'tool_use')).toBe(true);
    let state = createInitialState('codex');
    events.forEach((event, eventIndex) => { state = reduceConversationEvent(state, { event, eventIndex, seq: eventIndex + 1, persistId: `m${eventIndex}`, runId: 'r', generation: 'g', engine: 'codex', createdAt: 1700000000000 + eventIndex }); });
    const view = show(state.messages);
    expect(view.container.textContent).toContain('Read source');
    expect(view.container.textContent).toContain('Validate change');
    const group = view.container.querySelector('button[aria-expanded="false"]');
    if (group) fireEvent.click(group);
    expect(view.container.querySelector('[data-message-client-id]')).toBeTruthy();
    const toolButton = view.container.querySelector('[data-message-client-id] button');
    expect(toolButton).toBeTruthy();
    fireEvent.click(toolButton!);
    expect(screen.getByTestId('diff').textContent).toContain('a.ts');
    expect(screen.getByTestId('diff').getAttribute('data-allow-reveal')).toBe('false');
    adapter.dispose();
  });

  it('shows delivered inline images outside the tool work group without invoking local file protocols', async () => {
    const png = 'data:image/png;base64,iVBORw0KGgo=';
    const view = show([{ clientId: 'tool', role: 'tool_use', content: '', toolName: 'image_generate', toolUseId: 't' }, { clientId: 'result', role: 'tool_result', toolUseId: 't', content: JSON.stringify({ xdt_image_url: png }) }]);
    await waitFor(() => expect(view.container.querySelector('img')?.getAttribute('src')).toBe(png));
    expect(view.container.querySelector('img[src^="xdt-file:"]')).toBeNull();
  });

  it('previews the already received Read text instead of opening a source path as an image', () => {
    const open = vi.fn();
    render(<AgentActionRow message={{ clientId: 'read', role: 'tool_use', content: '', toolName: 'Read', toolInput: { file_path: '/repo/a.ts' } }} toolResult="export const value = 1;" conversation={{ renderContent: (text) => text, renderMedia: () => null, onOpenFile: open }} />);
    fireEvent.click(screen.getByRole('button'));
    expect(open).not.toHaveBeenCalled();
    expect(screen.getByTestId('diff').textContent).toContain('export const value = 1;');
    expect(screen.getByTestId('diff').getAttribute('data-allow-reveal')).toBe('false');
  });

  it('renders actual translated Codex generated images with the Team read bridge', async () => {
    const adapter = createTeamEngineAdapter();
    adapter.start({ run_id: 'r', generation: 'g', engine: 'codex' });
    const translated = adapter.accept({ run_id: 'r', generation: 'g', engine: 'codex', direction: 'inbound', event: { method: 'item/completed', params: { threadId: 'th', turnId: 'turn', item: { type: 'imageGeneration', id: 'image', savedPath: '/tmp/generated.png', status: 'completed' } } } });
    let state = createInitialState('codex');
    translated.forEach((event, eventIndex) => { state = reduceConversationEvent(state, { event, eventIndex, seq: 1, runId: 'r', generation: 'g', engine: 'codex', createdAt: 1700000000000 }); });
    const read = vi.fn().mockResolvedValue({ dataUrl: 'data:image/png;base64,iVBORw0KGgo=', mimeType: 'image/png', byteLength: 8 });
    window.electronAPI = { team: { readConversationFile: read } } as never;
    const view = show(state.messages);
    await waitFor(() => expect(view.container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,iVBORw0KGgo='));
    expect(read).toHaveBeenCalledWith({ chatId: 'chat', path: '/tmp/generated.png' });
    adapter.dispose();
  });

  it('keeps subagent prose available under its native task card rather than dropping internal messages', () => {
    const view = show([{ clientId: 'agent', role: 'tool_use', content: '', toolName: 'Agent', toolUseId: 'toolu_task', toolInput: { description: 'Inspect module' } }, { clientId: 'child', role: 'assistant', content: 'Detailed child finding', parentToolUseId: 'toolu_task' }]);
    const summary = view.container.querySelector('summary');
    expect(summary).toBeTruthy();
    fireEvent.click(summary!);
    expect(screen.getAllByText('Detailed child finding')).toHaveLength(1);
    expect(summary!.parentElement?.textContent).toContain('Detailed child finding');
  });
});

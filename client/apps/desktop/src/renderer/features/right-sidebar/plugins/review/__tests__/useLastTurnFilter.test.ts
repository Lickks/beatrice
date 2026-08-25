// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const chat = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let messages: unknown[] = [];
  return {
    listeners,
    getMessages: () => messages,
    setMessages(next: unknown[]) {
      messages = next;
      for (const listener of listeners) listener();
    },
  };
});

vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    getSnapshot: () => ({ messages: chat.getMessages() }),
    subscribe: (_sessionId: string, listener: () => void) => {
      chat.listeners.add(listener);
      return () => chat.listeners.delete(listener);
    },
  },
}));

import type { ChatMessage } from '@/lib/makerChatStore';
import { absoluteToRepoRelative, collectLastTurnPaths, setsEqual, useLastTurnFilter } from '../useLastTurnFilter';

function msg(partial: Partial<ChatMessage>): ChatMessage {
  return {
    clientId: crypto.randomUUID(),
    role: 'assistant',
    content: '',
    ...partial,
  } as ChatMessage;
}

describe('useLastTurnFilter path collection', () => {
  it('converts absolute paths to repo-relative paths', () => {
    expect(absoluteToRepoRelative('/repo/src/app.ts', '/repo')).toBe('src/app.ts');
    expect(absoluteToRepoRelative('/other/app.ts', '/repo')).toBeNull();
  });

  it('collects Codex file_change paths from absolute and repo-relative change entries', () => {
    const paths = collectLastTurnPaths([
      msg({ role: 'user', content: 'change files' }),
      msg({
        role: 'tool_use',
        toolName: 'file_change',
        toolInput: {
          changes: [
            { path: '/repo/src/absolute.ts', kind: { type: 'update' } },
            { path: 'src/relative.ts', kind: { type: 'add' } },
            { path: 'src/delete.ts', kind: { type: 'delete' } },
          ],
        },
      }),
    ], '/repo');

    expect([...paths].sort()).toEqual(['src/absolute.ts', 'src/delete.ts', 'src/relative.ts']);
  });

  it('collects defensive move path fields from Codex update changes', () => {
    const paths = collectLastTurnPaths([
      msg({ role: 'user', content: 'move files' }),
      msg({
        role: 'tool_use',
        toolName: 'file_change',
        toolInput: {
          changes: [
            { path: 'src/old.ts', kind: { type: 'update', move_path: 'src/new.ts' } },
            { path: 'docs/old.md', kind: { type: 'update', movePath: '/repo/docs/new.md' } },
          ],
        },
      }),
    ], '/repo');

    expect([...paths].sort()).toEqual(['docs/new.md', 'docs/old.md', 'src/new.ts', 'src/old.ts']);
  });

  it('only scans messages after the latest user turn', () => {
    const paths = collectLastTurnPaths([
      msg({ role: 'user', content: 'first' }),
      msg({ role: 'tool_use', toolName: 'file_change', toolInput: { changes: [{ path: 'old.ts' }] } }),
      msg({ role: 'user', content: 'second' }),
      msg({ role: 'tool_use', toolName: 'file_change', toolInput: { changes: [{ path: 'new.ts' }] } }),
    ], '/repo');

    expect([...paths]).toEqual(['new.ts']);
  });

  it('treats equal path sets as the same snapshot', () => {
    const a = new Set(['src/a.ts', 'src/b.ts']);
    expect(setsEqual(a, new Set(['src/b.ts', 'src/a.ts']))).toBe(true);
    expect(setsEqual(a, new Set(['src/a.ts']))).toBe(false);
    expect(setsEqual(a, a)).toBe(true);
  });

  it('keeps the same path set identity while streaming messages do not add files', () => {
    chat.listeners.clear();
    chat.setMessages([
      msg({ role: 'user', content: 'edit' }),
      msg({
        role: 'tool_use',
        toolName: 'Edit',
        toolInput: { file_path: '/repo/src/app.ts' },
      }),
    ] as ChatMessage[]);

    const { result } = renderHook(() => useLastTurnFilter('last-turn-stream', '/repo'));
    const first = result.current;
    expect([...first]).toEqual(['src/app.ts']);

    act(() => {
      chat.setMessages([
        ...chat.getMessages(),
        msg({ role: 'assistant', content: 'still working' }),
      ] as ChatMessage[]);
    });

    expect(result.current).toBe(first);
    expect([...result.current]).toEqual(['src/app.ts']);
  });
});

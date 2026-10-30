import { describe, expect, it } from 'vitest';
import { translateTeamRawEvent } from './team-raw-events.js';

describe('translateTeamRawEvent', () => {
  it('uses the Claude translator for a raw assistant event', () => {
    const events = translateTeamRawEvent('claude', {
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'hello from team' }] },
    });
    expect(events.some((event) => event.type === 'text')).toBe(true);
  });

  it('uses the Codex translator for a raw item notification', () => {
    const events = translateTeamRawEvent('codex', {
      method: 'item/completed',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: { type: 'agentMessage', id: 'msg-1', text: 'hello from codex' },
      },
    });
    expect(events.some((event) => event.type === 'text')).toBe(true);
  });
});

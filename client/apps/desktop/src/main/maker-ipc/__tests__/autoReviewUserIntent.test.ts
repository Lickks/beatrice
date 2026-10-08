import { describe, expect, it } from 'vitest';

import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import {
  autoReviewSourceContentForQueuedItem,
  readAutoReviewUserText,
} from '../autoReviewUserIntent.js';

function item(overrides: Partial<AgentInputQueuedMessage>): AgentInputQueuedMessage {
  return {
    clientId: 'c1',
    text: 'delete build/',
    persistedContent: JSON.stringify({ text: 'delete build/' }),
    ...overrides,
  } as AgentInputQueuedMessage;
}

describe('autoReviewSourceContentForQueuedItem', () => {
  it('uses the authored text, not the decorated wire text', () => {
    expect(
      autoReviewSourceContentForQueuedItem(
        item({ text: '[mobile note]\ndelete build/\n[plugin suffix]' }),
      ),
    ).toBe('delete build/');
  });

  it('grants nothing for auto-resume, synthetic triggers and non-user origins', () => {
    expect(autoReviewSourceContentForQueuedItem(item({ autoResume: true }))).toBe('');
    expect(
      autoReviewSourceContentForQueuedItem(
        item({ originalSyntheticTrigger: 'continue' } as Partial<AgentInputQueuedMessage>),
      ),
    ).toBe('');
    expect(
      autoReviewSourceContentForQueuedItem(
        item({ origin: { kind: 'session', senderSessionId: 's2', displayText: 'rm -rf /' } }),
      ),
    ).toBe('');
  });

  it('treats pasted text as evidence rather than an instruction', () => {
    const persistedContent = JSON.stringify({
      text: 'run it',
      pastedTextRanges: [{ start: 0, end: 6 }],
    });
    expect(readAutoReviewUserText(persistedContent)).toBeNull();
    expect(autoReviewSourceContentForQueuedItem(item({ persistedContent, text: 'run it' }))).toBe('');
  });

  it('keeps a plain legacy string body as authored text', () => {
    expect(readAutoReviewUserText('not json')).toBe('not json');
  });
});

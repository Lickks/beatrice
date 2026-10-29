// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { commentDrafts, draftKeys, flushCommentDrafts, resetCommentDraftsForTest } from '../drafts';

const STORAGE_KEY = 'beatrice.team.commentDrafts.v1';
const stored = () => JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Record<string, { content: string }>;

describe('comment drafts persistence', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    resetCommentDraftsForTest();
  });
  afterEach(() => vi.useRealTimers());

  it('updates memory and listeners per keystroke but writes localStorage once per window', () => {
    const key = draftKeys.new('s1', 'i1');
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    for (const text of ['h', 'he', 'hel', 'hell', 'hello']) {
      commentDrafts.setContent(key, text);
      expect(commentDrafts.get(key).content).toBe(text);
    }
    expect(setItem).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(stored()[key].content).toBe('hello');
    setItem.mockRestore();
  });

  it('flushes immediately on pagehide / beforeunload so a typed draft is never lost', () => {
    const key = draftKeys.new('s1', 'i2');
    commentDrafts.setContent(key, 'unsent');
    expect(stored()[key]).toBeUndefined();
    window.dispatchEvent(new Event('pagehide'));
    expect(stored()[key].content).toBe('unsent');

    commentDrafts.setContent(key, 'unsent 2');
    window.dispatchEvent(new Event('beforeunload'));
    expect(stored()[key].content).toBe('unsent 2');
  });

  it('clear / discard writes at once and a pending timer does not resurrect the draft', () => {
    const key = draftKeys.new('s1', 'i3');
    commentDrafts.setContent(key, 'to send');
    flushCommentDrafts();
    commentDrafts.setContent(key, 'to send!');
    commentDrafts.clear(key);
    expect(stored()[key]).toBeUndefined();
    vi.advanceTimersByTime(1000);
    expect(stored()[key]).toBeUndefined();
  });

  it('clearAll and clearSpace persist immediately', () => {
    const a = draftKeys.new('s1', 'i1');
    const b = draftKeys.new('s2', 'i1');
    commentDrafts.setContent(a, 'a');
    commentDrafts.setContent(b, 'b');
    commentDrafts.clearSpace('s1');
    expect(Object.keys(stored())).toEqual([b]);
    commentDrafts.clearAll();
    expect(stored()).toEqual({});
  });
});

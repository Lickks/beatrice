// @vitest-environment jsdom

/**
 * contextUsageNotice —— 「上下文占用偏高，建议另起任务」这条一次性告知的按任务记账。
 *
 * 与 xUsageNotice / inheritedSubscriptionNotice 同形态，但按 sessionId 记账：同一任务被
 * 反复提醒等于噪音，点一次 X 就不再出。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  acknowledgeContextUsageNotice,
  getAcknowledgedContextUsageNotices,
  isContextUsageNoticeAcknowledged,
  resetContextUsageNoticeMemoryState,
} from '@/state/contextUsageNotice';

const STORAGE_KEY = 'contextUsageNotice.acknowledgedSessionIds';

describe('contextUsageNotice', () => {
  beforeEach(() => {
    localStorage.clear();
    resetContextUsageNoticeMemoryState();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    resetContextUsageNoticeMemoryState();
  });

  it('点过的任务判已读, 没点过的不判', () => {
    const snap = getAcknowledgedContextUsageNotices();
    expect(isContextUsageNoticeAcknowledged(snap, 'sess-1')).toBe(false);
    acknowledgeContextUsageNotice('sess-1');
    expect(isContextUsageNoticeAcknowledged(getAcknowledgedContextUsageNotices(), 'sess-1')).toBe(true);
    // 按 sessionId 记账:另一个任务有自己的提醒
    expect(isContextUsageNoticeAcknowledged(getAcknowledgedContextUsageNotices(), 'sess-2')).toBe(
      false,
    );
  });

  it('多个任务累积而不是互相覆盖', () => {
    acknowledgeContextUsageNotice('sess-1');
    acknowledgeContextUsageNotice('sess-2');
    const snap = getAcknowledgedContextUsageNotices();
    expect(isContextUsageNoticeAcknowledged(snap, 'sess-1')).toBe(true);
    expect(isContextUsageNoticeAcknowledged(snap, 'sess-2')).toBe(true);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]')).toHaveLength(2);
  });

  it('坏数据按「没读过」处理, 不抛错', () => {
    for (const bad of ['not json', '{"a":1}', '42', '"sess-1"']) {
      localStorage.setItem(STORAGE_KEY, bad);
      expect(() => getAcknowledgedContextUsageNotices()).not.toThrow();
      expect(isContextUsageNoticeAcknowledged(getAcknowledgedContextUsageNotices(), 'sess-1')).toBe(
        false,
      );
    }
  });

  it('快照稳定且与插入顺序无关(useSyncExternalStore 依赖它按引用比对)', () => {
    acknowledgeContextUsageNotice('b');
    acknowledgeContextUsageNotice('a');
    const snap1 = getAcknowledgedContextUsageNotices();
    expect(getAcknowledgedContextUsageNotices()).toBe(snap1);
    expect(snap1).toBe(getAcknowledgedContextUsageNotices());
  });

  it('localStorage 一直写不进去时, 多个任务在内存兜底里累积而不是互相覆盖', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });
    acknowledgeContextUsageNotice('sess-1');
    acknowledgeContextUsageNotice('sess-2');
    const snap = getAcknowledgedContextUsageNotices();
    expect(isContextUsageNoticeAcknowledged(snap, 'sess-1')).toBe(true);
    expect(isContextUsageNoticeAcknowledged(snap, 'sess-2')).toBe(true);
  });

  it('写成功后不留内存态: 别人清掉 key 之后本窗口要跟着回到未读', () => {
    acknowledgeContextUsageNotice('sess-1');
    expect(isContextUsageNoticeAcknowledged(getAcknowledgedContextUsageNotices(), 'sess-1')).toBe(
      true,
    );
    localStorage.clear();
    expect(isContextUsageNoticeAcknowledged(getAcknowledgedContextUsageNotices(), 'sess-1')).toBe(
      false,
    );
  });
});

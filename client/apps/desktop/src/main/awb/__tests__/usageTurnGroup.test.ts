import { describe, expect, it } from 'vitest';

import { clearAwbUsageTurnGroup, peekAwbUsageTurnGroup, takeAwbUsageTurnGroup } from '../usageTurnGroup.js';

describe('takeAwbUsageTurnGroup', () => {
  it('续跑边界与随后的收尾共用一个分组号, 收尾后下一轮换新号', () => {
    const first = takeAwbUsageTurnGroup('s1', true);
    expect(takeAwbUsageTurnGroup('s1', true)).toBe(first);
    expect(takeAwbUsageTurnGroup('s1', false)).toBe(first);
    expect(takeAwbUsageTurnGroup('s1', false)).not.toBe(first);
  });

  it('普通一轮每次都是新号, 会话之间互不影响', () => {
    const a = takeAwbUsageTurnGroup('s2', true);
    const b = takeAwbUsageTurnGroup('s3', false);
    expect(b).not.toBe(a);
    expect(takeAwbUsageTurnGroup('s2', false)).toBe(a);
  });

  it('会话关闭后不再沿用没等到收尾的分组号', () => {
    const open = takeAwbUsageTurnGroup('s4', true);
    clearAwbUsageTurnGroup('s4');
    expect(takeAwbUsageTurnGroup('s4', false)).not.toBe(open);
  });

  it('补报沿用还开着或刚收尾的那一轮的分组号,且不改分组状态', () => {
    const open = takeAwbUsageTurnGroup('s5', true);
    expect(peekAwbUsageTurnGroup('s5')).toBe(open);
    const closed = takeAwbUsageTurnGroup('s5', false);
    expect(closed).toBe(open);
    expect(peekAwbUsageTurnGroup('s5')).toBe(open);
    expect(takeAwbUsageTurnGroup('s5', false)).not.toBe(open);
  });

  it('会话关闭后补报不再挂到旧分组号上', () => {
    const last = takeAwbUsageTurnGroup('s6', false);
    clearAwbUsageTurnGroup('s6');
    expect(peekAwbUsageTurnGroup('s6')).not.toBe(last);
  });
});

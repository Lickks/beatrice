// @vitest-environment jsdom
import { fireEvent, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useScrollRestore } from '../scrollRestore';

describe('useScrollRestore', () => {
  it('captures the last list position before the browser clamps it on a layout change', () => {
    const element = document.createElement('div');
    const hook = renderHook(
      ({ key }) => useScrollRestore(key, element, true),
      { initialProps: { key: 'list-scroll-test' } },
    );
    element.scrollTop = 250;
    fireEvent.scroll(element);
    element.scrollTop = 520;
    hook.result.current();
    element.scrollTop = 0;
    hook.rerender({ key: 'board-scroll-test' });
    hook.rerender({ key: 'list-scroll-test' });
    expect(element.scrollTop).toBe(520);
  });

  it('restores each horizontal view independently after remounting', () => {
    const first = document.createElement('div');
    const last = document.createElement('div');
    const original = renderHook(() => useScrollRestore('horizontal-first', first, true, false, 'scrollLeft'));
    first.scrollLeft = 420;
    fireEvent.scroll(first);
    original.unmount();
    const next = renderHook(() => useScrollRestore('horizontal-last', last, true, false, 'scrollLeft'));
    expect(last.scrollLeft).toBe(0);
    next.unmount();
    renderHook(() => useScrollRestore('horizontal-first', last, true, false, 'scrollLeft'));
    expect(last.scrollLeft).toBe(420);
    expect(last.scrollTop).toBe(0);
  });
});

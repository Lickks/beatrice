import { useSyncExternalStore } from 'react';

const NARROW_QUERY = '(max-width: 1099px)';

/** 窗口是否窄于 1100px（跟着窗口大小变）。Team 的窄窗口布局都按这一个断点。 */
export function useNarrowWindow(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const mq = window.matchMedia?.(NARROW_QUERY);
      mq?.addEventListener('change', onChange);
      return () => mq?.removeEventListener('change', onChange);
    },
    () => window.matchMedia?.(NARROW_QUERY).matches ?? false,
  );
}

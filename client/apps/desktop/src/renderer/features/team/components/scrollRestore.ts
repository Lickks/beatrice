/**
 * 回到页面时恢复滚动位置（照 Multica use-issue-detail-scroll-restore）：滚动时按 `key` 记下 scrollTop（本次运行内、最多 100 个），
 * 同一个 key 的页面再挂上、内容就绪（`ready`）后滚回去。内容是异步长出来的（时间线、图片、列表分组），
 * 连续几帧确认停在目标位置才收手，最多试 30 帧。任务详情（每个任务一个 key）和任务列表（每个视图 + 显示方式一个 key）用它。
 * `skipRestore`：这次挂上另有要滚去的地方（任务详情定位到某条评论），只记不滚回。
 */
import { useLayoutEffect, useRef } from 'react';

const positions = new Map<string, number>();
const MAX_KEYS = 100;

function save(key: string, top: number) {
  positions.delete(key);
  if (positions.size >= MAX_KEYS) positions.delete(positions.keys().next().value!);
  positions.set(key, top);
}

export function useScrollRestore(key: string, el: HTMLElement | null, ready: boolean, skipRestore = false) {
  const restored = useRef<string | null>(null);

  useLayoutEffect(() => {
    if (!el || !ready) return;
    const onScroll = () => save(key, el.scrollTop);
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      onScroll();
      el.removeEventListener('scroll', onScroll);
    };
  }, [el, key, ready]);

  useLayoutEffect(() => {
    if (!el || !ready || restored.current === key) return;
    restored.current = key;
    if (skipRestore) return;
    const target = positions.get(key) ?? 0;
    if (target <= 1) return;
    el.scrollTop = target;
    let frame = 0;
    let attempts = 0;
    let stable = 0;
    const tick = () => {
      if (!el.isConnected) return;
      attempts += 1;
      if (Math.abs(el.scrollTop - target) <= 1) stable += 1;
      else {
        stable = 0;
        el.scrollTop = target;
      }
      if (stable < 2 && attempts < 30) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [el, key, ready, skipRestore]);
}

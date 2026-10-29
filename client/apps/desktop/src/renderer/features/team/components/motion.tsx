/**
 * Team 动效的几块共用件（照 Multica：ShimmerText、NavigationProgress、issue-peek / batch-action-toolbar 的进退场、use-run-comment-motion 的 reveal）。
 * 样式在 globals.css「Team 动效」一节，时长走 --motion-* token，减弱动效时自动归零。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type AnimationEvent,
  type ComponentProps,
} from 'react';

import { cn } from '@/lib/utils';

/** 单行活动文字（「执行中」「3 个员工工作中」）：字不动，一道高光扫过 */
export function ShimmerText({
  children,
  active = true,
  className,
  ...props
}: Omit<ComponentProps<'span'>, 'children'> & { children: string; active?: boolean }) {
  return (
    <span className={cn(active && 'shimmer-text', className)} {...props}>
      {children}
      {active && (
        <span className="shimmer-text-window" aria-hidden>
          <span className="shimmer-text-copy">{children}</span>
        </span>
      )}
    </span>
  );
}

/**
 * 让一块东西先播完退场动画再卸载：value 变成 null 时继续交出上一次的值，state 为 'closed'，
 * 元素上的 `.team-*[data-state=closed]` 播完（animationend）才真卸。没有动画（jsdom、样式没挂上）就当场卸。
 *
 *   const p = usePresence(peekId);
 *   {p.value && <aside ref={p.ref} data-state={p.state} onAnimationEnd={p.onAnimationEnd} className="team-slide-right" />}
 */
export function usePresence<T>(value: T | null | undefined) {
  const [last, setLast] = useState<T | null>(value ?? null);
  if (value != null && value !== last) setLast(value);
  const closing = value == null && last != null;
  const node = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!closing) return;
    const name = node.current ? getComputedStyle(node.current).animationName : 'none';
    if (!name || name === 'none') setLast(null);
  }, [closing]);
  const ref = useCallback((el: HTMLElement | null) => {
    node.current = el;
  }, []);
  const onAnimationEnd = useCallback(
    (e: AnimationEvent) => {
      if (closing && e.target === e.currentTarget) setLast(null);
    },
    [closing],
  );
  return {
    value: value ?? last,
    state: (closing ? 'closed' : 'open') as 'open' | 'closed',
    ref,
    onAnimationEnd,
  };
}

/** 新出现的一块轻轻浮上来（Web Animations，照 Multica use-run-comment-motion 的 reveal）；减弱动效时不动 */
export function reveal(
  el: Element | null | undefined,
  duration = 150,
  translate = 0,
): Animation | undefined {
  if (!el?.animate || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  return el.animate(
    translate
      ? [
          { opacity: 0, transform: `translateY(${translate}px)` },
          { opacity: 1, transform: 'translateY(0)' },
        ]
      : [{ opacity: 0 }, { opacity: 1 }],
    { duration, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' },
  );
}

// 内容区顶部的进度扫光：页面里有一段「点了、内容还在换」的空档（如收件箱右侧详情 useDeferredValue 落后一拍）就报上来
let pending = 0;
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
const bump = (delta: 1 | -1) => {
  pending = Math.max(0, pending + delta);
  listeners.forEach((fn) => fn());
};

/** 报告一段页内内容切换：pending 为真期间顶部进度条亮着（照 Multica useReportNavigating） */
export function useReportNavigating(busy: boolean): void {
  useEffect(() => {
    if (!busy) return;
    bump(1);
    return () => bump(-1);
  }, [busy]);
}

/** 2px 品牌色进度扫光：亮起即显示，熄灭时淡出 200ms 再撤掉扫光，免得隐藏时还在跑无限动画 */
export function NavigationProgress() {
  const busy = useSyncExternalStore(subscribe, () => pending > 0);
  const [sweep, setSweep] = useState(false);
  useEffect(() => {
    if (busy) setSweep(true);
  }, [busy]);
  return (
    <div
      aria-hidden
      data-team-nav-progress={busy ? 'on' : 'off'}
      onTransitionEnd={(e) => {
        if (e.propertyName === 'opacity' && !busy) setSweep(false);
      }}
      className={cn(
        'pointer-events-none absolute inset-x-0 top-0 z-50 h-0.5 overflow-hidden transition-opacity duration-200',
        busy ? 'opacity-100' : 'opacity-0',
      )}
    >
      {sweep && <div className="team-nav-progress-sweep h-full w-1/3 bg-[var(--accent-cta-bg)]" />}
    </div>
  );
}

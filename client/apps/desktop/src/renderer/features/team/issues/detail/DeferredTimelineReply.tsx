import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';

const REPLY_OVERSCAN = 800;
const BUFFER_BATCH_SIZE = 4;
const VISIBLE_PASSES_PER_FRAME = 2;
const DEFAULT_REPLY_HEIGHT = 240;
const MAX_MEASURED_REPLIES = 1_000;
const replyHeights = new Map<string, number>();

function saveReplyHeight(key: string, height: number) {
  replyHeights.delete(key);
  if (replyHeights.size >= MAX_MEASURED_REPLIES) replyHeights.delete(replyHeights.keys().next().value!);
  replyHeights.set(key, height);
}

const scrollKeys = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);

export function onTimelineScrollInput(scroller: HTMLElement, cancel: () => void) {
  const keydown = (event: KeyboardEvent) => {
    if (scrollKeys.has(event.key) && !event.isComposing
        && event.target instanceof Node && scroller.contains(event.target)) cancel();
  };
  const events = ['wheel', 'pointerdown', 'touchstart'];
  events.forEach((event) => scroller.addEventListener(event, cancel, { passive: true }));
  scroller.ownerDocument.addEventListener('keydown', keydown, true);
  return () => {
    events.forEach((event) => scroller.removeEventListener(event, cancel));
    scroller.ownerDocument.removeEventListener('keydown', keydown, true);
  };
}

type ReplyVisibility = {
  show: (visible: boolean) => void;
  nearby: boolean;
};
const replyViewports = new WeakMap<HTMLElement, ReplyViewport>();

export function cancelReplyScrollCompensation(scroller: HTMLElement) {
  replyViewports.get(scroller)?.cancelCompensation();
}

function hasActiveInteraction(row: HTMLElement, selection: Selection | null): boolean {
  return row.contains(row.ownerDocument.activeElement)
    || Boolean(row.querySelector('[contenteditable="true"], [aria-expanded="true"]'))
    || Boolean(selection && selection.rangeCount > 0 && !selection.isCollapsed && selection.getRangeAt(0).intersectsNode(row));
}

/** One frame queue per scroll container. Read geometry first, then commit in
 * viewport order so heavy offscreen Markdown cannot delay visible replies. */
class ReplyViewport {
  private readonly rows = new Map<HTMLElement, ReplyVisibility>();
  private readonly resize: ResizeObserver | undefined;
  private readonly detachScrollInput: () => void;
  private compensation: ResizeObserver | undefined;
  private frame: number | undefined;

  constructor(private readonly scroller: HTMLElement) {
    this.resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(this.schedule);
    this.resize?.observe(scroller);
    scroller.addEventListener('scroll', this.schedule, { passive: true });
    this.detachScrollInput = onTimelineScrollInput(scroller, this.cancelCompensation);
  }

  add(row: HTMLElement, visibility: ReplyVisibility) {
    this.rows.set(row, visibility);
    this.resize?.observe(row);
    this.schedule();
    return () => {
      this.resize?.unobserve(row);
      this.rows.delete(row);
      if (this.rows.size) return;
      this.resize?.disconnect();
      this.cancelCompensation();
      this.detachScrollInput();
      this.scroller.removeEventListener('scroll', this.schedule);
      if (this.frame !== undefined) window.cancelAnimationFrame(this.frame);
      replyViewports.delete(this.scroller);
    };
  }

  cancelCompensation = () => {
    this.compensation?.disconnect();
    this.compensation = undefined;
  };

  schedule = () => {
    if (this.frame !== undefined || !this.rows.size) return;
    this.frame = window.requestAnimationFrame(this.update);
  };

  private update = () => {
    this.frame = undefined;
    // When replacing a placeholder reveals another row, fill it before
    // spending a render on the buffer. Bound synchronous commits per frame.
    for (let pass = 0; pass < VISIBLE_PASSES_PER_FRAME; pass++) {
      const view = this.scroller.getBoundingClientRect();
      if (!this.scroller.isConnected || view.height <= 0 || view.width <= 0) return;
      const visible: ReplyVisibility[] = [];
      const buffered: { visibility: ReplyVisibility; rect: DOMRect }[] = [];
      const hidden: ReplyVisibility[] = [];
      const selection = this.scroller.ownerDocument.getSelection();
      for (const [row, visibility] of this.rows) {
        const rect = row.getBoundingClientRect();
        if (rect.height <= 0 || rect.width <= 0) continue;
        if (rect.bottom > view.top && rect.top < view.bottom) {
          if (!visibility.nearby) visible.push(visibility);
        } else if (rect.bottom > view.top - REPLY_OVERSCAN && rect.top < view.bottom + REPLY_OVERSCAN) {
          if (!visibility.nearby) buffered.push({ visibility, rect });
        } else if (visibility.nearby && !hasActiveInteraction(row, selection)) {
          hidden.push(visibility);
        }
      }
      if (visible.length) {
        flushSync(() => visible.forEach((row) => this.setNearby(row, true)));
        continue;
      }
      buffered.sort((a, b) => Math.max(view.top - a.rect.bottom, a.rect.top - view.bottom)
        - Math.max(view.top - b.rect.bottom, b.rect.top - view.bottom));
      const next = buffered.slice(0, BUFFER_BATCH_SIZE);
      if (next.some(({ rect }) => rect.bottom <= view.top)) this.preserveReadingPosition(view);
      if (next.length || hidden.length) {
        flushSync(() => {
          hidden.forEach((row) => this.setNearby(row, false));
          next.forEach(({ visibility }) => this.setNearby(visibility, true));
        });
        this.schedule();
      }
      return;
    }
    this.schedule();
  };

  private setNearby(row: ReplyVisibility, nearby: boolean) {
    row.nearby = nearby;
    row.show(nearby);
  }

  private preserveReadingPosition(view: DOMRect) {
    if (this.compensation || typeof ResizeObserver === 'undefined') return;
    const anchor = [...this.scroller.querySelectorAll<HTMLElement>('[data-reply-anchor], [data-item-index]')]
      .find((node) => {
        const rect = node.getBoundingClientRect();
        return rect.bottom > view.top && rect.top < view.bottom
          && (node.hasAttribute('data-reply-anchor') || rect.top >= view.top);
      });
    if (!anchor) return;
    const top = anchor.getBoundingClientRect().top - view.top;
    const observer = new ResizeObserver(() => {
      if (this.compensation !== observer) return;
      this.cancelCompensation();
      if (!this.scroller.contains(anchor)) return;
      const difference = anchor.getBoundingClientRect().top - this.scroller.getBoundingClientRect().top - top;
      if (Math.abs(difference) >= 1) this.scroller.scrollTop += difference;
    });
    this.compensation = observer;
    observer.observe(anchor);
  }
}

export function DeferredTimelineReply({
  id, revision, scroller, virtualize, targeted, children, className,
}: {
  id: string;
  revision: number;
  scroller?: HTMLElement | null;
  virtualize: boolean;
  targeted: boolean;
  children: ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const deferred = virtualize && Boolean(scroller);
  const [nearby, setNearby] = useState(!deferred);
  const visibility = useRef<ReplyVisibility>({ nearby, show: setNearby });
  const mounted = !deferred || targeted || nearby;
  const heightKey = `${id}:${revision}:${scroller?.clientWidth ?? 0}`;

  useLayoutEffect(() => {
    const node = ref.current;
    if (!deferred || !scroller || !node) {
      visibility.current.nearby = true;
      setNearby(true);
      return;
    }
    let viewport = replyViewports.get(scroller);
    if (!viewport) {
      viewport = new ReplyViewport(scroller);
      replyViewports.set(scroller, viewport);
    }
    return viewport.add(node, visibility.current);
  }, [deferred, scroller]);

  useEffect(() => {
    const node = ref.current;
    if (!deferred || !mounted || !node) return;
    const measure = () => {
      const height = node.getBoundingClientRect().height;
      if (height > 0) saveReplyHeight(`${id}:${revision}:${scroller?.clientWidth ?? 0}`, height);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [deferred, id, mounted, revision, scroller]);

  return (
    <div ref={ref} data-reply-anchor={id} className={className}
      style={mounted ? undefined : { height: replyHeights.get(heightKey) ?? DEFAULT_REPLY_HEIGHT }}>
      {mounted && children}
    </div>
  );
}

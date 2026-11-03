import { createElement, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useBlocker } from "react-router-dom";
import { ConfirmDialog } from "./dialogs";

const PREFIX = "awb-admin:";

/** 记住的选择：键自动加前缀 awb-admin:，值为 JSON。存不进去时只在本次会话内生效，不报错。 */
export function usePersistedState<T>(key: string, initial: T): [T, (next: T | ((prev: T) => T)) => void] {
  const storageKey = PREFIX + key;
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(storageKey);
      return raw == null ? initial : (JSON.parse(raw) as T);
    } catch {
      return initial;
    }
  });
  const set = useCallback(
    (next: T | ((prev: T) => T)) => {
      setValue((prev) => {
        const v = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
        try {
          localStorage.setItem(storageKey, JSON.stringify(v));
        } catch {
          /* 存不进去只在本次会话内生效 */
        }
        return v;
      });
    },
    [storageKey]
  );
  return [value, set];
}

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const on = () => setMatches(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [query]);
  return matches;
}

/** 启用时监听 Esc。handler 用 ref 保存，调用方每次渲染传新函数也不会重复订阅。 */
export function useEscape(enabled: boolean, onEsc: () => void) {
  const ref = useRef(onEsc);
  ref.current = onEsc;
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") ref.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled]);
}

export type LeaveGuardOptions = {
  /** 确认框正文 */
  message?: string;
  /**
   * 同一路径下只有这些查询参数变化时放行（如平台设置的 section 只是同页切分区，草稿保留）。
   * 其余参数变化、换路径一律拦。
   */
  allowParams?: string[];
};

/** 这次导航是否算「离开」：路径变了，或有不在 allowParams 里的查询参数变了。 */
function leavesPage(
  cur: { pathname: string; search: string },
  next: { pathname: string; search: string },
  allowParams: string[]
): boolean {
  if (cur.pathname !== next.pathname) return true;
  const a = new URLSearchParams(cur.search);
  const b = new URLSearchParams(next.search);
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    if (a.getAll(k).join("\0") !== b.getAll(k).join("\0") && !allowParams.includes(k)) return true;
  }
  return false;
}

/**
 * 有未保存修改时拦住离开：站内跳转（含侧栏链接、浏览器前进后退）弹居中确认，关闭或刷新标签页走 beforeunload。
 * 换路径、或查询串里非 allowParams 的参数变化都算离开（切版本会拦，切分区若列入 allowParams 则放行）。
 * 返回的 dialog 必须渲染在页面里：`const { dialog } = useLeaveGuard(dirty);` … `{dialog}`。需在 data router 下使用。
 */
export function useLeaveGuard(dirty: boolean, opts: LeaveGuardOptions = {}): { dialog: ReactNode } {
  const message = opts.message ?? "离开后，这里未保存的修改会丢失。";
  const allowParams = opts.allowParams ?? [];
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) => dirty && leavesPage(currentLocation, nextLocation, allowParams)
  );

  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  const pending = blocker.state === "blocked" ? blocker : null;
  // hooks.ts 不含 JSX，用 createElement 生成确认框。
  const dialog = createElement(ConfirmDialog, {
    open: pending !== null,
    title: "放弃未保存的修改？",
    body: message,
    confirmLabel: "放弃并离开",
    cancelLabel: "留下",
    danger: true,
    onConfirm: () => pending?.proceed(),
    onCancel: () => pending?.reset(),
  });
  return { dialog };
}

export type Polled<T> = {
  data: T | undefined;
  /** 最近一次失败的原因；失败后保留旧数据。 */
  error: unknown;
  updatedAt: Date | null;
  loading: boolean;
  reload: () => void;
};

/**
 * 轮询读取。intervalFor(data) 决定下一次等多久（毫秒），可按数据动态变（有进行中就快，没有就慢）。
 * 页面不可见时暂停，回到可见立即读一次。
 */
export function usePolling<T>(
  fetcher: () => Promise<T>,
  intervalFor: (data: T | undefined) => number,
  deps: unknown[] = []
): Polled<T> {
  const [state, setState] = useState<{ data?: T; error?: unknown; updatedAt: Date | null; done: boolean }>({
    updatedAt: null,
    done: false,
  });
  const [tick, setTick] = useState(0);
  const fetchRef = useRef(fetcher);
  fetchRef.current = fetcher;
  const intervalRef = useRef(intervalFor);
  intervalRef.current = intervalFor;

  useEffect(() => {
    let alive = true;
    let timer: number | undefined;
    let latest: T | undefined;

    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(run, intervalRef.current(latest));
    };
    const run = () => {
      if (!alive || document.visibilityState !== "visible") return;
      fetchRef.current().then(
        (data) => {
          if (!alive) return;
          latest = data;
          setState({ data, error: undefined, updatedAt: new Date(), done: true });
          schedule();
        },
        (error) => {
          if (!alive) return;
          setState((s) => ({ ...s, error, done: true }));
          schedule();
        }
      );
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        window.clearTimeout(timer);
        run();
      } else {
        window.clearTimeout(timer);
      }
    };

    document.addEventListener("visibilitychange", onVisibility);
    run();
    return () => {
      alive = false;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick, ...deps]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data: state.data, error: state.error, updatedAt: state.updatedAt, loading: !state.done, reload };
}

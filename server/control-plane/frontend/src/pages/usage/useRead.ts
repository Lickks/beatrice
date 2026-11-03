import { useCallback, useEffect, useRef, useState } from "react";

export type ReadState<T> = {
  data?: T;
  /** 最近一次失败的原因；失败后保留旧数据。 */
  error?: unknown;
  loading: boolean;
  updatedAt: Date | null;
  reload: () => void;
};

/**
 * 页面读取：依赖变化或手动刷新时重新读。只采用最新一次请求的结果（序号保护）。
 */
export function useRead<T>(fetcher: () => Promise<T>, deps: unknown[]): ReadState<T> {
  const [state, setState] = useState<{ data?: T; error?: unknown; loading: boolean; updatedAt: Date | null }>({
    loading: true,
    updatedAt: null,
  });
  const [tick, setTick] = useState(0);
  const seq = useRef(0);
  const fetchRef = useRef(fetcher);
  fetchRef.current = fetcher;

  useEffect(() => {
    const mine = ++seq.current;
    setState((s) => ({ ...s, loading: true }));
    fetchRef.current().then(
      (data) => {
        if (mine === seq.current) setState({ data, error: undefined, loading: false, updatedAt: new Date() });
      },
      (error) => {
        if (mine === seq.current) setState((s) => ({ ...s, error, loading: false }));
      }
    );
    // deps 由调用方给出，tick 用于手动刷新。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick, ...deps]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { ...state, reload };
}

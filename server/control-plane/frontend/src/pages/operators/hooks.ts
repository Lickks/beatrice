import { useCallback, useEffect, useRef, useState } from "react";

export type Load<T> = {
  data: T | undefined;
  /** 最近一次失败；失败后保留上一次成功的数据。 */
  error: unknown;
  loading: boolean;
  updatedAt: Date | null;
  reload: () => void;
};

/** 一次性读取（不轮询）。deps 变化时重读。 */
export function useFetch<T>(fetcher: () => Promise<T>, deps: unknown[]): Load<T> {
  const [state, setState] = useState<{ data?: T; error?: unknown; loading: boolean; updatedAt: Date | null }>({
    loading: true,
    updatedAt: null,
  });
  const [tick, setTick] = useState(0);
  const fetchRef = useRef(fetcher);
  fetchRef.current = fetcher;

  useEffect(() => {
    let alive = true;
    setState((s) => ({ ...s, loading: true }));
    fetchRef.current().then(
      (data) => {
        if (alive) setState({ data, error: undefined, loading: false, updatedAt: new Date() });
      },
      (error) => {
        if (alive) setState((s) => ({ ...s, error, loading: false }));
      }
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick, ...deps]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data: state.data, error: state.error, loading: state.loading, updatedAt: state.updatedAt, reload };
}

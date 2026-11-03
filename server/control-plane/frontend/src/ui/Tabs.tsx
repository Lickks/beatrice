import { useCallback, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";

export type TabItem<K extends string> = { key: K; label: ReactNode };

/** 分区页签（展示）。配合 useUrlTab 使用。 */
export function Tabs<K extends string>({
  items,
  value,
  onChange,
  label,
}: {
  items: TabItem<K>[];
  value: K;
  onChange: (k: K) => void;
  label: string;
}) {
  return (
    <div className="tabs" role="tablist" aria-label={label}>
      {items.map((it) => (
        <button
          key={it.key}
          type="button"
          role="tab"
          aria-selected={it.key === value}
          className={`tab${it.key === value ? " is-on" : ""}`}
          onClick={() => onChange(it.key)}
        >
          {it.label}
        </button>
      ))}
    </div>
  );
}

/**
 * 页签与 URL 同步（?tab=）。值不在 keys 里时落到 fallback。
 * 返回 [当前页签, 切换函数]；切换只改这一个参数，其他参数保留。
 */
export function useUrlTab<K extends string>(keys: readonly K[], fallback: K, param = "tab"): [K, (k: K) => void] {
  const [sp, setSp] = useSearchParams();
  const raw = sp.get(param);
  const active = (keys as readonly string[]).includes(raw ?? "") ? (raw as K) : fallback;
  const setActive = useCallback(
    (k: K) => {
      setSp(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set(param, k);
          return next;
        },
        { replace: true }
      );
    },
    [setSp, param]
  );
  return [active, setActive];
}

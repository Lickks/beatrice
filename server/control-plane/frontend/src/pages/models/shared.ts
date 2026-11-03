// 模型相关四个页面（模型目录、模型分组、额度、平台设置）共用的读取与判定。
import { useCallback, useEffect, useRef, useState } from "react";
import type { ControlPlaneOperator, ControlSettings, GlobalModelCatalog, GlobalModelCatalogMeta, ModelEngine } from "../../api";

export type Loaded<T> = {
  data: T | undefined;
  /** 最近一次失败；失败后保留旧数据。 */
  error: unknown;
  loading: boolean;
  updatedAt: Date | null;
  reload: () => void;
  setData: (next: T) => void;
};

/** 一次性读取（无轮询）。deps 变化或 reload 时重读。 */
export function useLoad<T>(fetcher: () => Promise<T>, deps: unknown[] = []): Loaded<T> {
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
      },
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick, ...deps]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  const setData = useCallback(
    (next: T) => setState((s) => ({ ...s, data: next, error: undefined, updatedAt: new Date() })),
    [],
  );
  return { data: state.data, error: state.error, loading: state.loading, updatedAt: state.updatedAt, reload, setData };
}

export function isEngine(v: unknown): v is ModelEngine {
  return v === "claude" || v === "codex";
}

/** 订阅认证（claude_subscription / subscription / chatgpt 等）与网关认证两类。 */
export function isSubscriptionMode(mode: string | null | undefined): boolean {
  return /subscription|chatgpt/.test(mode ?? "");
}

/** 引擎当前认证模式；Claude 没有分引擎字段时回退顶层 mode。 */
export function authModeOf(s: ControlSettings | undefined, engine: ModelEngine): string {
  return s?.auth?.engines?.[engine] ?? (engine === "claude" ? s?.auth?.mode ?? "" : "");
}

export function catalogOf(
  s: ControlSettings | undefined,
  engine: ModelEngine,
): { catalog?: GlobalModelCatalog; meta?: GlobalModelCatalogMeta } {
  return engine === "claude"
    ? { catalog: s?.catalog, meta: s?.catalog_meta }
    : { catalog: s?.codex_catalog, meta: s?.codex_catalog_meta };
}

export function catalogCount(c?: GlobalModelCatalog): number {
  return c?.models?.length ?? c?.model_ids?.length ?? 0;
}

/** 目录可信：有目录、非陈旧、无刷新错误、不在加载中。「已下架」只在可信时判定。 */
export function catalogTrusted(c?: GlobalModelCatalog, meta?: GlobalModelCatalogMeta): boolean {
  return catalogCount(c) > 0 && !meta?.stale && !meta?.last_error && !meta?.loading && !meta?.pending;
}

/** 目录的认证模式与当前设置的认证模式是不是同一类。 */
export function catalogMismatch(c: GlobalModelCatalog | undefined, meta: GlobalModelCatalogMeta | undefined, mode: string): boolean {
  const built = c?.auth_mode ?? meta?.auth_mode;
  if (!built || !mode) return false;
  return isSubscriptionMode(built) !== isSubscriptionMode(mode);
}

/** 账号显示名：真人登录名；数字员工「员工名 · 空间名」，档案已删除按规则退回。 */
export function accountName(op: Pick<ControlPlaneOperator, "username" | "display_name" | "kind" | "employee">): string {
  if (op.kind !== "ai") return op.username;
  const name = op.employee?.name ?? op.display_name ?? op.username;
  const space = op.employee ? op.employee.space_name || "团队空间已删除" : "团队空间已删除";
  return `${name} · ${space}`;
}

/** 账号列表搜索：登录名、显示名、员工名、空间名都能搜到，不区分大小写。 */
export function accountSearchable(op: ControlPlaneOperator): string {
  return [op.username, op.display_name, op.employee?.name, op.employee?.space_name, op.employee?.owner_name, op.unix_user]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

/** 连接测试失败原因（spec-B 2.6）。code/status 来自上游，text 是原报错文字。 */
export function connectionFailureText(input: { code?: string; status?: number | string; text?: string }): string {
  const code = String(input.code ?? "").toUpperCase();
  const status = String(input.status ?? "");
  const text = input.text ?? "";
  const rules: Array<[boolean, string]> = [
    [code === "AUTH_INVALID" || status === "401" || /unauthorized|invalid api key/i.test(text), "API Key 无效或未授权"],
    [code === "AUTH_FORBIDDEN" || status === "403", "无权访问该模型"],
    [code === "MODEL_NOT_FOUND" || status === "404", "模型不存在或无权使用"],
    [code === "RATE_LIMITED" || status === "429", "上游限流，请稍后重试"],
    [code === "QUOTA_EXCEEDED", "额度不足或已达到用量上限"],
    [code === "ENDPOINT_NOT_FOUND", "上游不支持 Messages 接口"],
    [code === "WIRE_INCOMPATIBLE", "上游 Messages 协议不兼容"],
    [code === "UPSTREAM_ERROR" || /^5\d\d$/.test(status), "上游服务异常"],
    [code === "UPSTREAM_UNREACHABLE", "无法连接上游服务"],
    [code === "TIMEOUT" || /timeout|超时/i.test(text), "连接上游超时"],
    [code === "INVALID_RESPONSE", "上游响应格式异常"],
  ];
  for (const [hit, msg] of rules) if (hit) return msg;
  return text.trim() || "连接测试失败，请检查模型与上游配置";
}

/** 把 rpc 抛出的「原因 (错误码)」拆开，交给 connectionFailureText。 */
export function connectionFailureFromError(err: unknown): string {
  if (err instanceof TypeError) return "无法连接上游服务";
  const msg = err instanceof Error ? err.message : String(err ?? "");
  const m = /\(([A-Za-z0-9_]+)\)\s*$/.exec(msg);
  const code = m?.[1];
  return connectionFailureText({ code: code && !/^\d+$/.test(code) ? code : undefined, status: code && /^\d{3}$/.test(code) ? code : undefined, text: msg });
}

/** 等 predicate 成立，每 intervalMs 读一次，最多 maxMs。返回是否成立。 */
export async function pollUntil<T>(read: () => Promise<T>, done: (v: T) => boolean, maxMs: number, intervalMs = 2000): Promise<T | null> {
  const start = Date.now();
  for (;;) {
    const v = await read();
    if (done(v)) return v;
    if (Date.now() - start >= maxMs) return null;
    await new Promise((r) => window.setTimeout(r, intervalMs));
  }
}

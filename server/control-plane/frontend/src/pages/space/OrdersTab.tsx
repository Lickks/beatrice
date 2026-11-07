// 「清理记录」页签：每张清理单的来源、目标、释放、跳过；点一行在右侧抽屉看每个账号的结果，
// 执行中的能取消，进回收站的能整批放回原位置。有执行中的单子时每 2 秒刷新。
import { useCallback, useEffect, useState } from "react";
import { spaceApi, type ControlPlaneOperator, type SpaceOrder, type SpaceRule } from "../../api";
import { accountName } from "../../components/AccountLabel";
import { bytes } from "../../components/nodeResources";
import { EmptyState, ErrorBar, RelTime, Section, StatusDot, toast } from "../../components/ui";
import { IconRefresh } from "../../icons";
import Drawer from "../models/Drawer";
import "../../styles/settings.css";
import { errorText, MODE_LABEL, ORDER_SOURCE, ORDER_STATUS, orderSummary, SKIP_REASON } from "./shared";

export default function OrdersTab({
  token,
  operators,
  rules,
  focus,
  onFocus,
}: {
  token: string;
  operators: ControlPlaneOperator[];
  rules: SpaceRule[];
  focus: string;
  onFocus: (orderId: string) => void;
}) {
  const [orders, setOrders] = useState<SpaceOrder[] | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    try {
      setOrders((await spaceApi.orders(token)).orders);
      setError("");
    } catch (e) {
      setError(errorText(e));
    }
  }, [token]);
  useEffect(() => { void load(); }, [load]);
  const running = !!orders?.some((o) => o.status === "running");
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void load(), 2000);
    return () => clearInterval(timer);
  }, [running, load]);

  const byId = new Map(operators.map((op) => [op.id, op]));
  const nameOf = (id: string, fallback = "") => { const op = byId.get(id); return op ? accountName(op) : fallback || id; };
  const ruleName = (id: string | null) => rules.find((r) => r.id === id)?.name || id || "";
  const current = orders?.find((o) => o.id === focus);

  return (
    <>
      {error && <ErrorBar onRetry={() => void load()}>{error}</ErrorBar>}
      <Section title="清理记录" desc="最近 100 张。" plain actions={<button type="button" className="secondary sm" onClick={() => void load()}><IconRefresh />刷新</button>}>
        <div className="ltable">
          <table className="mp-t">
            <thead><tr><th>发起时间</th><th>来源</th><th>方式</th><th>账号</th><th>状态</th><th className="r">腾出</th><th className="r">清掉 / 跳过 / 失败</th></tr></thead>
            <tbody>
              {(orders || []).map((order) => {
                const s = orderSummary(order);
                const [label, tone] = ORDER_STATUS[order.status];
                return (
                  <tr key={order.id} className="clickable" onClick={() => onFocus(order.id)}>
                    <td><RelTime value={order.created_at} /></td>
                    <td>{ORDER_SOURCE[order.source]}{order.rule_id && <span className="muted"> · {ruleName(order.rule_id)}</span>}</td>
                    <td>{MODE_LABEL[order.mode]}</td>
                    <td>{order.targets.length === 1 ? nameOf(order.targets[0].user_id) : `${order.targets.length} 个`}</td>
                    <td><StatusDot tone={tone}>{label}{order.status === "running" && ` ${order.results.length}/${order.targets.length}`}</StatusDot></td>
                    <td className="r num">{bytes(order.freed_bytes)}</td>
                    <td className="r num">{s.cleaned} / {s.skipped} / {s.failed}</td>
                  </tr>
                );
              })}
              {orders && !orders.length && <tr><td colSpan={7}><EmptyState>还没有清理记录</EmptyState></td></tr>}
              {!orders && !error && <tr><td colSpan={7}><EmptyState loading /></td></tr>}
            </tbody>
          </table>
        </div>
      </Section>
      {current && <OrderPanel token={token} order={current} nameOf={nameOf} onClose={() => onFocus("")} onChanged={load} />}
    </>
  );
}

function OrderPanel({
  token,
  order,
  nameOf,
  onClose,
  onChanged,
}: {
  token: string;
  order: SpaceOrder;
  nameOf: (id: string, fallback?: string) => string;
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const [busy, setBusy] = useState("");
  const [label] = ORDER_STATUS[order.status];
  const act = async (key: string, fn: () => Promise<string>) => {
    setBusy(key);
    try {
      toast(await fn());
      await onChanged();
    } catch (e) {
      toast(errorText(e), { ms: 8000 });
    } finally {
      setBusy("");
    }
  };
  return (
    <Drawer title={`清理单 ${order.id}`} sub={<p className="muted">{`${ORDER_SOURCE[order.source]} · ${MODE_LABEL[order.mode]} · ${label} · 腾出 ${bytes(order.freed_bytes)}`}</p>} onClose={onClose}>
      <div className="space-panel">
        {order.error && <p className="err">{order.error}</p>}
        {order.status === "running" && (
          <p>
            已完成 {order.results.length} / {order.targets.length} 个账号。{" "}
            <button type="button" className="secondary sm" disabled={!!busy || order.cancel_requested}
              onClick={() => void act("cancel", async () => { await spaceApi.cancel(token, order.id); return "已请求取消，当前账号做完后停下"; })}>
              {order.cancel_requested ? "正在取消…" : "取消"}
            </button>
          </p>
        )}
        <p className="muted">发起于 {new Date(order.created_at).toLocaleString("zh-CN", { hour12: false })}{order.client_ip ? ` · ${order.client_ip}` : ""}</p>
        {order.results.map((r) => (
          <div key={r.user_id} className="space-result">
            <h3>
              {nameOf(r.user_id, r.username)} <span className="muted">· 腾出 {bytes(r.freed_bytes)}</span>
              {order.mode === "trash" && r.cleaned.length > 0 && (
                <button type="button" className="secondary sm" disabled={!!busy}
                  onClick={() => void act(r.user_id, async () => { const out = await spaceApi.restore(token, r.user_id, order.id); return `放回 ${out.restored.length} 项${out.skipped.length ? `，${out.skipped.length} 项没放回` : ""}`; })}>
                  放回原位置
                </button>
              )}
            </h3>
            {r.status === "failed" && <p className="err">失败：{r.error}</p>}
            {r.cleaned.length > 0 && <details><summary>清掉 {r.cleaned.length} 项</summary><ul className="mono">{r.cleaned.map((p) => <li key={p}>{p}</li>)}</ul></details>}
            {r.skipped.length > 0 && <details open><summary>跳过 {r.skipped.length} 项</summary><ul className="mono">{r.skipped.map((s) => <li key={s.path}>{s.path} <span className="muted">· {SKIP_REASON[s.reason] || s.reason}</span></li>)}</ul></details>}
            {r.failed.length > 0 && <details open><summary className="err">删不掉 {r.failed.length} 项</summary><ul className="mono">{r.failed.map((p) => <li key={p}>{p}</li>)}</ul></details>}
          </div>
        ))}
        {!order.results.length && <EmptyState>{order.status === "running" ? "正在处理第一个账号…" : "没有账号结果"}</EmptyState>}
      </div>
    </Drawer>
  );
}

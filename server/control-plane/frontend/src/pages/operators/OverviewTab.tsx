// 概况：只放头部没有的东西——本档用量、近 7 天趋势、运行中的会话、Linux 用户隔离。
import { useEffect, useState } from "react";
import { doctorOperatorNode, getOperatorNodeUsage, listOperatorNodeSessions, provisionOperatorNode, type AdminData } from "../../api";
import { Field, Fields, Meter, RelTime, Section, StatusDot } from "../../components/ui";
import { engineName } from "../../components/SessionTable";
import { isAiAccount } from "../../components/AccountLabel";
import { EmployeeCard } from "./teamParts";
import { bytes, obj, pick, quotaInfo, rowsOf, tokens } from "./data";
import type { DetailCtx } from "./types";

export default function OverviewTab({ ctx }: { ctx: DetailCtx }) {
  const { operator, detail, nodeError, token } = ctx;
  const q = quotaInfo(detail);
  const [running, setRunning] = useState<AdminData[]>([]);
  const [daily, setDaily] = useState<AdminData[]>([]);

  useEffect(() => {
    let live = true;
    listOperatorNodeSessions(token, operator.id, { limit: 50 })
      .then((r) => live && setRunning(rowsOf(r, "sessions").filter((s) => s.status === "running")))
      .catch(() => live && setRunning([]));
    getOperatorNodeUsage(token, operator.id, 7)
      .then((r) => live && setDaily(rowsOf(r, "daily")))
      .catch(() => live && setDaily([]));
    return () => {
      live = false;
    };
  }, [token, operator.id, ctx.rev]);

  const doctor = obj(pick(detail, "doctor"));
  const checks: AdminData[] = Array.isArray(doctor.checks) ? doctor.checks : [];
  const maxDay = Math.max(1, ...daily.map((d) => Number(d.total_tokens || 0)));
  const weekTokens = daily.reduce((sum, d) => sum + Number(d.total_tokens || 0), 0);
  const runningTotal = operator.session_count ?? operator.sessions ?? running.length;
  const unavailable = <span className="muted">不可用</span>;

  return (
    <div className="acc-pane">
      {isAiAccount(operator) && <EmployeeCard operator={operator} />}
      <Section title="用量" actions={<button type="button" className="quiet sm" onClick={() => ctx.goTab("usage")}>详细用量 →</button>}>
        <Fields min={260}>
          <Field
            label="本档 Token 用量（5 小时）"
            hint={nodeError ? undefined : q.resetsAt
              ? `${new Date(Number(q.resetsAt) * 1000).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })} 重置`
              : "订阅窗口不可用，按最近 5 小时滚动统计"}
          >
            {nodeError ? unavailable : q.tokenPct === null ? (
              <>{tokens(q.tokenUsed)} · 不限</>
            ) : (
              <Meter value={q.tokenPct} warnAt={79} badAt={99} label={`${tokens(q.tokenUsed)} / ${tokens(q.tokenLimit)}（${q.tokenPct}%）`} />
            )}
          </Field>
          <Field label="工作区占用">
            {nodeError ? unavailable : q.wsPct === null ? (
              <>{bytes(q.wsUsed)} · 不限</>
            ) : (
              <Meter value={q.wsPct} warnAt={79} badAt={99} label={`${bytes(q.wsUsed)} / ${bytes(q.wsLimit)}`} />
            )}
          </Field>
        </Fields>
        <h3 className="sub-title">近 7 天{daily.length ? ` · 合计 ${tokens(weekTokens)} Token` : ""}</h3>
        {daily.length ? (
          <div className="acc-mini">
            {daily.map((d, i) => {
              const n = Number(d.total_tokens || 0);
              const day = String(d.day || d.date || i);
              return (
                <div className="acc-mini-col" key={day} title={`${day}: ${tokens(n)} Token`}>
                  <i style={{ height: `${Math.max(Math.round((n / maxDay) * 100), n ? 4 : 0)}%` }} />
                  <span>{day.slice(-2)}</span>
                </div>
              );
            })}
          </div>
        ) : (
          <p className="muted acc-empty">节点没有返回近 7 天用量。</p>
        )}
      </Section>

      <Section
        title={<>运行中的会话 {!nodeError && <span className="muted">{String(runningTotal)}</span>}</>}
        actions={<button type="button" className="danger sm" disabled={ctx.busy || !!nodeError} onClick={() => ctx.confirm("stop")}>停止运行时</button>}
        plain={running.length === 0}
      >
        {running.length === 0 ? (
          <p className="muted acc-empty">{nodeError ? "归属节点不可用，无法读取。" : "当前没有运行中的会话。"}</p>
        ) : (
          <>
            <ul className="acc-run-list">
              {running.slice(0, 6).map((s, i) => (
                <li key={String(s.id || i)}>
                  <StatusDot tone="ok">{String(s.workspace_name || s.cwd || "会话")}</StatusDot>
                  <span className="muted">{engineName(s.engine)}</span>
                  <span className="muted"><RelTime value={s.updated_at} /></span>
                </li>
              ))}
            </ul>
            {running.length > 6 && <button type="button" className="quiet sm acc-more-link" onClick={() => ctx.goTab("sessions")}>全部会话 →</button>}
          </>
        )}
      </Section>

      <Section
        title="Linux 用户隔离"
        actions={
          <>
            <button type="button" className="secondary sm" disabled={ctx.busy} onClick={() => void ctx.run(() => doctorOperatorNode(token, operator.id), "Doctor 检查完成")}>运行 Doctor</button>
            <button type="button" className="secondary sm" title="Doctor 只读检查；修复会重设目录属主和 mode" disabled={ctx.busy} onClick={() => void ctx.run(() => provisionOperatorNode(token, operator.id), "目录权限修复完成")}>修复目录权限</button>
          </>
        }
      >
        <Fields min={200}>
          <Field label="GID">{pick(detail, "unix_gid", "isolation.unix_gid") ?? operator.unix_gid ?? "-"}</Field>
          <Field label="HOME"><span className="mono">{pick(detail, "home_dir", "isolation.home_dir") || "-"}</span></Field>
          <Field label="Doctor" wide>
            {Object.keys(doctor).length === 0 ? (
              <span className="muted">尚未运行</span>
            ) : (
              <div className="acc-doctor">
                <StatusDot tone={doctor.ok ? "ok" : "bad"}>{doctor.ok ? "全部通过" : "有未通过项"}</StatusDot>
                {!doctor.ok && checks.filter((c) => !c.ok).map((c, i) => <div className="err" key={i}>{c.name}：{c.detail || "失败"}</div>)}
              </div>
            )}
          </Field>
        </Fields>
      </Section>
    </div>
  );
}

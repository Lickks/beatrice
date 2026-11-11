// 概况：只放头部和属性栏没有的东西——运行中的会话、Linux 用户隔离。
import { useEffect, useState } from "react";
import { doctorOperatorNode, listOperatorNodeSessions, provisionOperatorNode, type AdminData } from "../../api";
import { Field, Fields, RelTime, Section, StatusDot } from "../../components/ui";
import { engineName } from "../../components/SessionTable";
import { isAiAccount } from "../../components/AccountLabel";
import { EmployeeCard } from "./teamParts";
import { obj, pick, rowsOf } from "./data";
import type { DetailCtx } from "./types";

export default function OverviewTab({ ctx }: { ctx: DetailCtx }) {
  const { operator, detail, nodeError, token } = ctx;
  const [running, setRunning] = useState<AdminData[]>([]);

  useEffect(() => {
    let live = true;
    listOperatorNodeSessions(token, operator.id, { limit: 50 })
      .then((r) => live && setRunning(rowsOf(r, "sessions").filter((s) => s.status === "running")))
      .catch(() => live && setRunning([]));
    return () => {
      live = false;
    };
  }, [token, operator.id, ctx.rev]);

  const doctor = obj(pick(detail, "doctor"));
  const checks: AdminData[] = Array.isArray(doctor.checks) ? doctor.checks : [];
  const runningTotal = operator.session_count ?? operator.sessions ?? running.length;

  return (
    <div className="acc-pane">
      {isAiAccount(operator) && <EmployeeCard operator={operator} />}
      <Section
        title={<>运行中的会话 {!nodeError && <span className="muted">{String(runningTotal)}</span>}</>}
        actions={running.length > 0 ? <button type="button" className="danger sm" disabled={ctx.busy || !!nodeError} onClick={() => ctx.confirm("stop")}>停止运行时</button> : <span className="tag">{nodeError ? "不可用" : "空闲"}</span>}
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

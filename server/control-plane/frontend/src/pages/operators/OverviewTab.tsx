import { useEffect, useState } from "react";
import { doctorOperatorNode, getOperatorNodeUsage, listOperatorNodeSessions, provisionOperatorNode, type AdminData } from "../../api";
import { Meter, RelTime, StatusDot } from "../../components/ui";
import { isAi } from "../operatorShared";
import { groupCount, groupEmpty } from "./Attrs";
import Block, { KV } from "./Block";
import { bytes, fmtTime, obj, pick, quotaInfo, rowsOf, tokens } from "./data";
import { engineName } from "../../components/SessionTable";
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

  const group = ctx.groups.find((item) => item.id === operator.model_group_id);
  const doctor = obj(pick(detail, "doctor"));
  const checks: AdminData[] = Array.isArray(doctor.checks) ? doctor.checks : [];
  const maxDay = Math.max(1, ...daily.map((d) => Number(d.total_tokens || 0)));
  const weekTokens = daily.reduce((sum, d) => sum + Number(d.total_tokens || 0), 0);
  const runningTotal = operator.session_count ?? operator.sessions ?? running.length;
  const unavailable = <span className="muted">不可用</span>;

  return (
    <div className="acc-cards">
      <Block title="额度">
        <div className="acc-quota">
          <div className="acc-quota-l">5 小时 token 额度</div>
          {nodeError ? unavailable : q.tokenPct === null ? (
            <span>本档已用 {tokens(q.tokenUsed)} · 不限</span>
          ) : (
            <Meter value={q.tokenPct} warnAt={79} badAt={99} label={`${tokens(q.tokenUsed)} / ${tokens(q.tokenLimit)}（${q.tokenPct}%）`} />
          )}
          {!nodeError && (
            <div className="muted acc-quota-s">
              {q.resetsAt
                ? `${new Date(Number(q.resetsAt) * 1000).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })} 重置`
                : "订阅窗口不可用，按最近 5 小时滚动统计"}
            </div>
          )}
        </div>
        <div className="acc-quota">
          <div className="acc-quota-l">工作区用量</div>
          {nodeError ? unavailable : q.wsPct === null ? (
            <span>{bytes(q.wsUsed)} / 不限</span>
          ) : (
            <Meter value={q.wsPct} warnAt={79} badAt={99} label={`${bytes(q.wsUsed)} / ${bytes(q.wsLimit)}`} />
          )}
        </div>
      </Block>

      <Block
        title={<>运行中的会话 <span className="muted">{nodeError ? "" : String(runningTotal)}</span></>}
        action={<button type="button" className="danger sm" disabled={ctx.busy || !!nodeError} onClick={() => ctx.confirm("stop")}>停止运行时</button>}
      >
        {running.length === 0 ? (
          <p className="muted acc-empty">{nodeError ? "归属节点不可用，无法读取。" : "当前没有运行中的会话。"}</p>
        ) : (
          <ul className="acc-run-list">
            {running.slice(0, 6).map((s, i) => (
              <li key={String(s.id || i)}>
                <StatusDot tone="ok">{String(s.workspace_name || s.cwd || "会话")}</StatusDot>
                <span className="badge neutral">{engineName(s.engine)}</span>
                <span className="muted"><RelTime value={s.updated_at} /></span>
              </li>
            ))}
          </ul>
        )}
        {running.length > 6 && <button type="button" className="quiet sm" onClick={() => ctx.goTab("sessions")}>全部会话 →</button>}
      </Block>

      <Block title="近 7 天用量" action={<button type="button" className="quiet sm" onClick={() => ctx.goTab("usage")}>详细用量 →</button>}>
        {daily.length ? (
          <>
            <div className="acc-mini">
              {daily.map((d, i) => {
                const n = Number(d.total_tokens || 0);
                const day = String(d.day || d.date || i);
                return (
                  <div className="acc-mini-col" key={day} title={`${day}: ${tokens(n)} tokens`}>
                    <i style={{ height: `${Math.max(Math.round((n / maxDay) * 100), n ? 4 : 0)}%` }} />
                    <span>{day.slice(-2)}</span>
                  </div>
                );
              })}
            </div>
            <div className="muted">合计 {tokens(weekTokens)} tokens</div>
          </>
        ) : (
          <p className="muted acc-empty">节点没有返回近 7 天用量。</p>
        )}
      </Block>

      <Block title="模型分组">
        <KV label="当前分组">{group ? group.name : operator.model_group_name || "未挂分组（按平台默认分组）"}</KV>
        {group && !groupEmpty(group) && (
          <KV label="可用模型">
            {(["claude", "codex"] as const).map((engine) => (groupCount(group, engine) ? <span key={engine} className="mr-8"><b>{engine}</b> {groupCount(group, engine)} 个</span> : null))}
          </KV>
        )}
        {group && groupEmpty(group) && <StatusDot tone="bad">该分组两个引擎都是空清单，此账号没有模型可用</StatusDot>}
      </Block>

      <Block
        title="Linux 用户隔离"
        className="wide"
        action={
          <>
            <button type="button" className="secondary sm" disabled={ctx.busy} onClick={() => void ctx.run(() => doctorOperatorNode(token, operator.id), "Doctor 检查完成")}>运行 Doctor</button>
            <button type="button" className="secondary sm" title="Doctor 只读检查；修复会重设目录属主和 mode" disabled={ctx.busy} onClick={() => void ctx.run(() => provisionOperatorNode(token, operator.id), "目录权限修复完成")}>修复目录权限</button>
          </>
        }
      >
        <KV label="Unix 用户">{pick(detail, "unix_user", "isolation.unix_user") || operator.unix_user || "未绑定"}</KV>
        <KV label="UID / GID">{pick(detail, "unix_uid", "isolation.unix_uid") ?? operator.unix_uid ?? "-"} / {pick(detail, "unix_gid", "isolation.unix_gid") ?? operator.unix_gid ?? "-"}</KV>
        <KV label="HOME"><span className="mono">{pick(detail, "home_dir", "isolation.home_dir") || "-"}</span></KV>
        {Object.keys(doctor).length > 0 && (
          <div className="acc-doctor">
            <StatusDot tone={doctor.ok ? "ok" : "bad"}>Doctor：{doctor.ok ? "全部通过" : "有未通过项"}</StatusDot>
            {!doctor.ok && checks.filter((c) => !c.ok).map((c, i) => <div className="err" key={i}>{c.name}：{c.detail || "失败"}</div>)}
          </div>
        )}
      </Block>

      <Block title="登录信息" className="wide">
        <KV label="最近登录">{isAi(operator) ? "数字员工不登录" : operator.last_login_at ? fmtTime(operator.last_login_at) : "无记录"}</KV>
        <KV label="创建时间">{fmtTime(operator.created_at)}</KV>
        <KV label="更新时间">{fmtTime(operator.updated_at)}</KV>
        <KV label="密码">{isAi(operator) ? "数字员工不能用账号密码登录，没有密码可重置。" : "重置后新密码只显示一次，旧的登录凭证立即失效（右上角「重置密码」）。"}</KV>
      </Block>
    </div>
  );
}

// 右侧团队空间详情：统计、风险处理、成员、数字员工、删除空间。只有元数据，不含任务 / 评论 / 指令正文。
import { useState } from "react";
import { Link } from "react-router-dom";
import {
  archiveTeamEmployee,
  deleteTeamEmployee,
  deleteTeamSpace,
  restoreTeamEmployee,
  setTeamMemberRole,
  transferTeamEmployee,
  type ControlPlaneOperator,
  type TeamSpaceDetail,
  type TeamSpaceEmployee,
} from "../../api";
import ConfirmDialog from "../../components/ConfirmDialog";
import { RelTime, Section, Stat, Stats, StatusDot, toast } from "../../components/ui";
import { IconBack } from "../../icons";
import { engineLabel, fmt, fmtCost } from "../insights/format";
import { lifecycleLabel, lifecycleTone, message } from "../operatorShared";
import { ACCESS_LABEL, ROLE_LABEL } from "./teamShared";

type Pending =
  | { kind: "transfer"; emp: TeamSpaceEmployee; ownerId: string; ownerName: string }
  | { kind: "delete"; emp: TeamSpaceEmployee }
  | { kind: "space" };

export default function SpaceDetail({
  token,
  detail,
  humans,
  onChanged,
  onBack,
  onDeleted,
}: {
  token: string;
  detail: TeamSpaceDetail;
  /** 站点内启用中的真人账号，用来指定 owner */
  humans: ControlPlaneOperator[];
  onChanged: () => void;
  onBack: () => void;
  onDeleted: () => void;
}) {
  const { space, members, employees } = detail;
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [newOwner, setNewOwner] = useState("");

  const act = async (fn: () => Promise<unknown>, ok: string, after: () => void = onChanged) => {
    setBusy(true);
    try {
      await fn();
      toast(ok);
      setPending(null);
      after();
    } catch (e) {
      toast(message(e), { ms: 8000 });
    } finally {
      setBusy(false);
    }
  };

  const memberIds = new Set(members.map((m) => m.user_id));
  const roleOf = new Map(members.map((m) => [m.user_id, m.role]));
  const ownerCandidates = humans.filter((h) => roleOf.get(h.id) !== "owner");
  const transferTargets = members.filter((m) => m.active && m.lifecycle === "active");
  const risky = space.no_active_owner || space.stuck_employee_count > 0;

  return (
    <div className="acc-detail-inner">
      <button type="button" className="secondary sm acc-back" onClick={onBack}><IconBack />团队空间列表</button>
      <div className="acc-head">
        <div className="acc-head-main">
          <span className="ava lg">{space.name.slice(0, 1).toUpperCase()}</span>
          <div className="acc-head-id">
            <h2>{space.name}</h2>
            <div className="acc-head-meta">
              <span>{space.slug}</span>
              <span>创建于 <RelTime value={space.created_at} /></span>
              <span>owner：{space.owners.length ? space.owners.map((o) => (o.active ? o.name : `${o.name}（已停用）`)).join("、") : "无"}</span>
            </div>
          </div>
        </div>
      </div>

      <Section>
        <Stats>
          <Stat label="成员" value={space.member_count} />
          <Stat label="数字员工" value={space.employee_count} sub={space.archived_employee_count ? `另有 ${space.archived_employee_count} 个已归档` : undefined} />
          <Stat label="近 7 天运行" value={space.runs_7d} />
          <Stat label="近 7 天失败" value={space.failed_runs_7d} />
          <Stat label="近 7 天 Token" value={fmt(space.tokens_7d)} />
          <Stat label="近 7 天费用（美元）" value={fmtCost(space.cost_7d)} />
        </Stats>
      </Section>

      {risky && (
        <div className="acc-risk-box">
          {space.no_active_owner && (
            <div className="acc-banner">
              <StatusDot tone="bad">没有可用的 owner</StatusDot>
              <span className="muted">下方「指定 owner」选一位启用中的真人账号。</span>
            </div>
          )}
          {space.stuck_employee_count > 0 && (
            <div className="acc-banner">
              <StatusDot tone="warn">{space.stuck_employee_count} 个员工无人能唤醒</StatusDot>
              <span className="muted">它们的所有者已停用或不再是成员；在员工表里标「所有者已停用」的行点「转交」。</span>
            </div>
          )}
        </div>
      )}

      <Section title="成员" desc="改角色立即生效；至少保留一个启用中的 owner。">
        <div className="table-wrap">
          <table>
            <thead>
              <tr><th>显示名</th><th>登录名</th><th>角色</th><th>账号状态</th><th>加入时间</th></tr>
            </thead>
            <tbody>
              {members.map((m) => (
                <tr key={m.user_id}>
                  <td><Link className="link" to={`/operators/${encodeURIComponent(m.user_id)}`}>{m.name}</Link></td>
                  <td className="muted">{m.username}</td>
                  <td>
                    <select
                      aria-label={`${m.name} 的角色`}
                      value={m.role}
                      disabled={busy}
                      onChange={(e) => void act(() => setTeamMemberRole(token, space.id, m.user_id, e.target.value as "owner" | "admin" | "member"), "角色已更新")}
                    >
                      {Object.entries(ROLE_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                    </select>
                  </td>
                  <td><StatusDot tone={lifecycleTone(m.lifecycle)}>{lifecycleLabel(m.lifecycle)}</StatusDot></td>
                  <td className="muted"><RelTime value={m.joined_at} /></td>
                </tr>
              ))}
              {!members.length && <tr><td colSpan={5} className="muted">没有成员</td></tr>}
            </tbody>
          </table>
        </div>
        <div className="acc-inline-form">
          <select aria-label="指定 owner" value={newOwner} disabled={busy} onChange={(e) => setNewOwner(e.target.value)}>
            <option value="">指定 owner：选一个启用中的真人账号…</option>
            {ownerCandidates.map((h) => (
              <option key={h.id} value={h.id}>
                {h.display_name || h.username}（{h.username}）{memberIds.has(h.id) ? `· 现为${ROLE_LABEL[roleOf.get(h.id) || "member"]}` : "· 非成员，将加入"}
              </option>
            ))}
          </select>
          <button type="button" className="secondary" disabled={busy || !newOwner} onClick={() => void act(() => setTeamMemberRole(token, space.id, newOwner, "owner"), "已指定 owner", () => { setNewOwner(""); onChanged(); })}>
            指定为 owner
          </button>
        </div>
      </Section>

      <Section title="数字员工" desc="含已归档。转交 / 归档 / 删除会记在团队侧的系统操作里。">
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>名字</th><th>所有者</th><th>Access</th><th>引擎 · 模型</th><th>节点</th><th>状态</th>
                <th>最近运行</th><th>30 天运行</th><th>进行中</th><th>操作</th>
              </tr>
            </thead>
            <tbody>
              {employees.map((e) => {
                const archived = e.state === "archived";
                return (
                  <tr key={e.id}>
                    <td><Link className="link" to={`/operators/${encodeURIComponent(e.id)}`}>{e.name}</Link></td>
                    <td>
                      {e.owner_name}
                      {!e.owner_ok && <> <span className="tag" title="所有者已停用或已不是该空间成员，需要转交">所有者已停用</span></>}
                    </td>
                    <td className="muted">{ACCESS_LABEL[e.access] || e.access}</td>
                    <td className="muted">{e.engine ? `${engineLabel(e.engine)} · ${e.model}` : e.model || "—"}</td>
                    <td className="muted">
                      {e.home_node_id ? <Link className="link" to={`/nodes/${encodeURIComponent(e.home_node_id)}`}>{e.home_node_name || e.home_node_id}</Link> : "未分配"}
                    </td>
                    <td><StatusDot tone={archived ? "off" : "ok"}>{archived ? "已归档" : "正常"}</StatusDot></td>
                    <td className="muted"><RelTime value={e.last_run_at} /></td>
                    <td className="muted">{e.runs_30d}</td>
                    <td className="muted">{e.active_runs}</td>
                    <td>
                      <div className="acc-cell-act">
                        <select
                          aria-label={`转交 ${e.name}`}
                          value=""
                          disabled={busy}
                          onChange={(ev) => {
                            const target = transferTargets.find((m) => m.user_id === ev.target.value);
                            if (target) setPending({ kind: "transfer", emp: e, ownerId: target.user_id, ownerName: target.name });
                          }}
                        >
                          <option value="">转交…</option>
                          {transferTargets.filter((m) => m.user_id !== e.owner_id).map((m) => <option key={m.user_id} value={m.user_id}>{m.name}</option>)}
                        </select>
                        <button
                          type="button"
                          className="quiet sm"
                          disabled={busy}
                          onClick={() => void act(() => (archived ? restoreTeamEmployee(token, e.id) : archiveTeamEmployee(token, e.id)), archived ? "已恢复" : "已归档")}
                        >
                          {archived ? "恢复" : "归档"}
                        </button>
                        <button type="button" className="danger sm" disabled={busy} onClick={() => setPending({ kind: "delete", emp: e })}>删除</button>
                      </div>
                    </td>
                  </tr>
                );
              })}
              {!employees.length && <tr><td colSpan={10} className="muted">这个空间没有数字员工</td></tr>}
            </tbody>
          </table>
        </div>
      </Section>

      <Section title="危险操作">
        <div className="acc-danger-list">
          <div className="acc-danger-row">
            <div className="acc-danger-text">
              <div className="acc-danger-title err">删除团队空间</div>
              <p>空间里的任务、项目、对话等全部删除，不可恢复。数字员工的 Linux 用户和工位保留，会出现在列表顶部的「已删空间遗留的数字员工」里等待清理。</p>
            </div>
            <button type="button" className="danger" disabled={busy} onClick={() => setPending({ kind: "space" })}>删除团队空间</button>
          </div>
        </div>
      </Section>

      <ConfirmDialog
        open={pending?.kind === "transfer"}
        title="转交数字员工"
        body={pending?.kind === "transfer" ? `把 ${pending.emp.name} 转交给 ${pending.ownerName}？此后只有新所有者能唤醒它。` : undefined}
        confirmLabel="确认转交"
        busy={busy}
        onConfirm={() => pending?.kind === "transfer" && void act(() => transferTeamEmployee(token, pending.emp.id, pending.ownerId), "已转交")}
        onCancel={() => setPending(null)}
      />
      <ConfirmDialog
        open={pending?.kind === "delete"}
        title="删除数字员工"
        body={
          pending?.kind === "delete" ? (
            <>
              <p>将删除 {pending.emp.name}：清掉节点上的工位和 Linux 用户，不可恢复。</p>
              <p className="muted">它负责的未完成任务会清空负责人，它负责的自动化会暂停；历史记录里保留它的名字。</p>
            </>
          ) : undefined
        }
        confirmLabel="确认删除"
        danger
        busy={busy}
        onConfirm={() => pending?.kind === "delete" && void act(() => deleteTeamEmployee(token, pending.emp.id), "员工已删除")}
        onCancel={() => setPending(null)}
      />
      <ConfirmDialog
        open={pending?.kind === "space"}
        title="删除团队空间"
        body="任务、项目、对话等全部删除，不可恢复。员工的 Linux 用户和工位保留，之后在「已删空间遗留的数字员工」里清理。"
        confirmLabel="确认删除"
        danger
        busy={busy}
        requiredInput={space.name}
        inputLabel={`输入空间名 ${space.name} 以确认`}
        onConfirm={() => void act(() => deleteTeamSpace(token, space.id), "团队空间已删除", onDeleted)}
        onCancel={() => setPending(null)}
      />
    </div>
  );
}

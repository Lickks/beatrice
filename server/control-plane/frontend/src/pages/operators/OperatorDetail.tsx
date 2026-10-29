// 右侧账号详情：头部（身份 + 操作）、可编辑字段、页签内容，以及这个账号相关的所有确认框。
import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  createOperatorNodeWorkspace,
  deleteOperator,
  getOperatorMigrationStatus,
  getOperatorNodeDetail,
  resetOperatorPassword,
  stopOperatorNodeRuntime,
  type AdminData,
  type ControlPlaneNode,
  type ModelGroup,
  type OperatorMigration,
} from "../../api";
import { accountName } from "../../components/AccountLabel";
import ConfirmDialog from "../../components/ConfirmDialog";
import Modal from "../../components/Modal";
import PasswordModal from "../../components/PasswordModal";
import { Copyable, ErrorBar, InlineSelect, RelTime, StatusDot, toast } from "../../components/ui";
import { IconBack } from "../../icons";
import {
  AI_CONFIRM_BODY,
  CONFIRM_BODY,
  isAi,
  lifecycleDone,
  lifecycleLabel,
  lifecycleOf,
  lifecycleTone,
  message,
  setOperatorLifecycle,
  type LifecycleTarget,
  type OperatorRow,
} from "../operatorShared";
import Attrs, { saveQuota } from "./Attrs";
import DangerTab from "./DangerTab";
import { pick, quotaInfo, quotaRaw } from "./data";
import { MIGRATION_PHASES, nodeLabelOf } from "./migrationParts";
import MigrationTab from "./MigrationTab";
import OverviewTab from "./OverviewTab";
import QuotaModal from "./QuotaModal";
import SessionsTab from "./SessionsTab";
import { HumanImpact, humanDeleteBlock } from "./teamParts";
import { TABS, type ConfirmKind, type DetailCtx, type QuotaKind, type Tab } from "./types";
import UsageTab from "./UsageTab";
import WorkspaceTab from "./WorkspaceTab";

export default function OperatorDetail({
  token,
  operator,
  nodes,
  groups,
  tab,
  rev,
  onTab,
  onChanged,
  onBack,
  onDeleted,
  onRequestNodeChange,
}: {
  token: string;
  operator: OperatorRow;
  nodes: ControlPlaneNode[];
  groups: ModelGroup[];
  tab: Tab;
  /** 外部（改节点 / 迁移确认框）做完后加一，详情据此重读 */
  rev: number;
  onTab: (tab: Tab) => void;
  onChanged: () => void;
  onBack: () => void;
  onDeleted: () => void;
  onRequestNodeChange: (nodeId: string) => void;
}) {
  const [detail, setDetail] = useState<AdminData>({});
  const [nodeError, setNodeError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [manual, setManual] = useState(0);
  const [migration, setMigration] = useState<OperatorMigration | null>(null);
  const [confirm, setConfirm] = useState<ConfirmKind | null>(null);
  const [quotaKind, setQuotaKind] = useState<QuotaKind | null>(null);
  const [wsOpen, setWsOpen] = useState(false);
  const [wsName, setWsName] = useState("");
  const [password, setPassword] = useState("");

  const life = lifecycleOf(operator);
  const ai = isAi(operator);
  const orphan = ai && !operator.employee;
  const title = accountName(operator);
  const deleteBlock = ai ? null : humanDeleteBlock(operator.team);
  const assigned = !!operator.home_node_id;
  const lastLogin = operator.last_login_at ?? pick(operator as Record<string, any>, "login.last_login_at");

  const loadNode = useCallback(async () => {
    if (!assigned) {
      setDetail({});
      setNodeError("这个账号还没有分配归属节点，节点上的数据（额度、工作区、会话）暂不可用。");
      return;
    }
    try {
      setDetail(await getOperatorNodeDetail(token, operator.id, true));
      setNodeError("");
    } catch (e) {
      setDetail({});
      setNodeError(`归属节点数据不可用：${message(e)}`);
    }
  }, [token, operator.id, assigned]);

  const refreshMigration = useCallback(async () => {
    try {
      setMigration((await getOperatorMigrationStatus(token, { userId: operator.id })).migration || null);
    } catch {
      /* 没有历史作业时按无处理，不打断页面 */
    }
  }, [token, operator.id]);

  useEffect(() => void loadNode(), [loadNode, operator.home_node_id, rev]);
  useEffect(() => void refreshMigration(), [refreshMigration, rev]);

  // 迁移进行中每 2 秒刷新进度；从进行中变成结束时重读账号与节点数据。
  useEffect(() => {
    if (migration?.state !== "running") return;
    const timer = window.setInterval(() => { if (!document.hidden) void refreshMigration(); }, 2000);
    return () => window.clearInterval(timer);
  }, [migration?.state, refreshMigration]);
  const prevState = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (prevState.current === "running" && migration && migration.state !== "running") {
      onChanged();
      void loadNode();
    }
    prevState.current = migration?.state;
  }, [migration?.state]);

  const run: DetailCtx["run"] = async (fn, ok, opts = {}) => {
    setBusy(true);
    setError("");
    try {
      await fn();
      toast(ok, { undo: opts.undo });
      const reload = opts.reload ?? "node";
      if (reload === "control" || reload === "both") onChanged();
      if (reload === "node" || reload === "both") await loadNode();
      return true;
    } catch (e) {
      if (opts.rethrow) throw e;
      setError(message(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const reloadAll = async () => {
    setError("");
    setManual((n) => n + 1);
    onChanged();
    await Promise.all([loadNode(), refreshMigration()]);
  };

  const setLife = (target: LifecycleTarget, undo = true) =>
    run(() => setOperatorLifecycle(token, operator.id, target), lifecycleDone(target, ai), {
      reload: "control",
      undo: undo ? () => void setLife(life as LifecycleTarget, false) : undefined,
    });

  const ctx: DetailCtx = {
    token, operator, nodes, groups, detail, nodeError, busy,
    rev: rev + manual,
    migration, setMigration, refreshMigration, run, setError, reloadAll,
    confirm: setConfirm,
    editQuota: setQuotaKind,
    newWorkspace: () => setWsOpen(true),
    goTab: onTab,
    requestNodeChange: onRequestNodeChange,
  };

  const q = quotaInfo(detail);
  const quotaName = quotaKind === "token" ? "Token 额度" : "工作区配额";
  const nodeName = operator.home_node_name || nodeLabelOf(nodes, operator.home_node_id || "") || "未分配节点";

  return (
    <div className="acc-detail-inner">
      <header className="acc-head">
        <button type="button" className="quiet sm acc-back" onClick={onBack}><IconBack />账号列表</button>
        <div className="acc-head-main">
          <span className={`ava lg${ai ? " ai" : ""}`}>{title.slice(0, 1).toUpperCase()}</span>
          <div className="acc-head-id">
            <h2>
              {title}
              <StatusDot tone={lifecycleTone(life)}>{lifecycleLabel(life)}</StatusDot>
            </h2>
            <div className="acc-head-meta">
              <span>{ai ? "数字员工" : "真人"}</span>
              {ai && <span>登录名 <Copyable text={operator.username} /></span>}
              <span>
                {operator.unix_user
                  ? <>Unix 用户 <Copyable text={operator.unix_user} /> · UID <Copyable text={String(operator.unix_uid ?? "")}>{operator.unix_uid ?? "?"}</Copyable></>
                  : "未 provision"}
              </span>
              <span>创建于 <RelTime value={operator.created_at} /></span>
              {!ai && <span>最近登录 <RelTime value={lastLogin} empty="从未登录" /></span>}
              <span>ID <Copyable text={operator.id}>{operator.id.length > 12 ? `${operator.id.slice(0, 8)}…` : operator.id}</Copyable></span>
            </div>
          </div>
        </div>
        <div className="acc-head-act">
          {!ai && <button type="button" className="secondary" disabled={busy} onClick={() => setConfirm("reset")}>重置密码</button>}
          <Link className="btn secondary" to={`/logs?operator=${encodeURIComponent(operator.username)}`}>查看日志</Link>
          <div className="acc-more">
            <InlineSelect
              value=""
              display="更多"
              options={[
                { value: "migrate", label: "迁移到其它节点…" },
                ...(orphan ? [] : ai
                  ? [
                      { value: "active", label: "恢复员工", disabled: life === "active" },
                      { value: "archived", label: "归档员工", disabled: life === "archived" },
                    ]
                  : [
                      { value: "active", label: "恢复启用", disabled: life === "active" },
                      { value: "suspended", label: "停用账号", disabled: life === "suspended" },
                      { value: "archived", label: "归档账号", disabled: life === "archived" },
                    ]),
                { value: "delete", label: <span className="err">{ai ? "删除员工…" : "永久删除…"}</span>, disabled: !!deleteBlock, hint: deleteBlock ? "先处理团队空间" : undefined },
              ]}
              onChange={(next) => {
                if (next === "migrate") onTab("migration");
                else if (next === "active") return setLife("active");
                else if (next === "suspended") setConfirm("suspend");
                else if (next === "archived") setConfirm("archive");
                else if (next === "delete") setConfirm("delete");
              }}
            />
          </div>
        </div>
      </header>

      {error && <ErrorBar onRetry={() => void reloadAll()}>{error}</ErrorBar>}
      {nodeError && <p className="resource-warning">{nodeError}</p>}
      {migration?.state === "running" && tab !== "migration" && (
        <div className="acc-banner">
          正在迁移 {nodeLabelOf(nodes, migration.source_node_id)} → {nodeLabelOf(nodes, migration.target_node_id)} · {MIGRATION_PHASES[migration.phase] || migration.phase}
          <button type="button" className="quiet sm" onClick={() => onTab("migration")}>查看进度</button>
        </div>
      )}

      <Attrs ctx={ctx} />

      <nav className="tabs acc-tabs" role="tablist">
        {TABS.map((item) => (
          <button key={item.id} role="tab" aria-selected={tab === item.id} className={`tab${tab === item.id ? " active" : ""}`} onClick={() => onTab(item.id)}>
            {item.label}
          </button>
        ))}
      </nav>

      {tab === "overview" && <OverviewTab ctx={ctx} />}
      {tab === "sessions" && <SessionsTab ctx={ctx} />}
      {tab === "usage" && <UsageTab ctx={ctx} />}
      {tab === "workspace" && <WorkspaceTab ctx={ctx} />}
      {tab === "migration" && <MigrationTab ctx={ctx} />}
      {tab === "danger" && <DangerTab ctx={ctx} />}

      <Modal
        open={wsOpen}
        title={`为 ${operator.username} 代建工作区`}
        onClose={() => setWsOpen(false)}
        footer={
          <>
            <button type="button" className="secondary" onClick={() => setWsOpen(false)}>取消</button>
            <button type="submit" form="workspace-form" disabled={busy || !wsName.trim()}>创建</button>
          </>
        }
      >
        <form
          id="workspace-form"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            void run(async () => { await createOperatorNodeWorkspace(token, operator.id, wsName.trim()); setWsName(""); setWsOpen(false); }, "工作区已创建");
          }}
        >
          <label>工作区名<input autoFocus value={wsName} onChange={(e) => setWsName(e.target.value)} /></label>
        </form>
      </Modal>

      {quotaKind && (
        <QuotaModal
          kind={quotaKind}
          initial={quotaKind === "token" ? q.tokenCustomM : q.wsCustomMb}
          busy={busy}
          onClose={() => setQuotaKind(null)}
          onSubmit={(value) => {
            const kind = quotaKind;
            const prev = quotaRaw(kind, q);
            const raw = kind === "token" ? Math.round(value * 1e6) : Math.round(value * 1048576);
            void run(() => saveQuota(ctx, kind, raw), `${quotaName}已保存`, {
              undo: () => void run(() => saveQuota(ctx, kind, prev), `${quotaName}已恢复`),
            }).then((ok) => ok && setQuotaKind(null));
          }}
        />
      )}

      <ConfirmDialog
        open={confirm === "reset"}
        title={`重置 ${operator.username} 的密码？`}
        body={CONFIRM_BODY.reset}
        confirmLabel="确认重置"
        busy={busy}
        onConfirm={() => {
          setConfirm(null);
          void run(async () => {
            const result = await resetOperatorPassword(token, operator.id);
            const fresh = result.password || result.initial_password || "";
            if (!fresh) throw new Error("密码已重置，但服务端没有返回新密码，请再重置一次。");
            setPassword(fresh);
          }, "密码已重置", { reload: "control" });
        }}
        onCancel={() => setConfirm(null)}
      />
      <ConfirmDialog
        open={confirm === "suspend"}
        title={`停用 ${operator.username}？`}
        body={<>{CONFIRM_BODY.suspend}<HumanImpact team={operator.team} /></>}
        confirmLabel="确认停用"
        danger
        busy={busy}
        onConfirm={() => { setConfirm(null); void setLife("suspended"); }}
        onCancel={() => setConfirm(null)}
      />
      <ConfirmDialog
        open={confirm === "archive"}
        title={ai ? `归档员工 ${title}？` : `归档 ${operator.username}？`}
        body={ai ? AI_CONFIRM_BODY.archive : <>{CONFIRM_BODY.archive}<HumanImpact team={operator.team} /></>}
        confirmLabel={ai ? "确认归档员工" : "确认归档"}
        danger
        busy={busy}
        onConfirm={() => { setConfirm(null); void setLife("archived"); }}
        onCancel={() => setConfirm(null)}
      />
      <ConfirmDialog
        open={confirm === "stop"}
        title={`停止 ${operator.username} 的运行时？`}
        body={ai ? AI_CONFIRM_BODY.stop : `会停掉该账号在 ${nodeName} 上的全部运行时进程，正在跑的任务会被中断，不删任何数据。`}
        confirmLabel="确认停止"
        danger
        busy={busy}
        onConfirm={() => { setConfirm(null); void run(() => stopOperatorNodeRuntime(token, operator.id), "该账号运行时已停止"); }}
        onCancel={() => setConfirm(null)}
      />
      <ConfirmDialog
        open={confirm === "delete"}
        title={ai ? `删除员工 ${title}` : "永久删除账号"}
        body={ai
          ? (orphan ? "所在团队空间已删除，只清理节点上的 Linux 用户和工位，不可恢复。归属节点离线时删不掉，等节点恢复后再删。" : `${AI_CONFIRM_BODY.delete}归属节点离线时删不掉，等节点恢复后再删。`)
          : "账号连同归属节点上的全部数据（工作区文件、会话记录、Linux 用户）一并永久删除，不可恢复。归属节点离线时删不掉，等节点恢复后再删。"}
        confirmLabel={ai ? "删除员工" : "永久删除"}
        danger
        busy={busy}
        requiredInput={title}
        inputLabel={`输入${ai ? "员工名" : "账号"} ${title} 以确认`}
        onConfirm={() => {
          setConfirm(null);
          void run(async () => { await deleteOperator(token, operator.id); }, ai ? "员工已删除" : "账号已删除", { reload: "none" }).then((ok) => ok && onDeleted());
        }}
        onCancel={() => setConfirm(null)}
      />
      {password && <PasswordModal operator={operator.username} password={password} onClose={() => setPassword("")} />}
    </div>
  );
}

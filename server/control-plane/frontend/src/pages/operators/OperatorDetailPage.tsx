// 账号详情（spec-A 4）。唯一主角：这个人的账号状态（归属节点、模型组、5 小时额度）；
// 唯一主动作：改其中一格。有问题的那格动作按钮变实心。迁移横条在所有分区都可见。
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  getOperatorMigrationStatus,
  getOperatorNodeDetail,
  listModelGroups,
  listNodes,
  listOperators,
  type ControlPlaneNode,
  type ControlPlaneOperator,
  type ModelGroup,
} from "../../api";
import { useAuth } from "../../auth";
import { friendlyError } from "../../errors";
import { fmtPercent } from "../../format";
import {
  BackLink,
  Copyable,
  ErrorBar,
  Meter,
  MoreMenu,
  OneTimeSecret,
  StatusMark,
  Tabs,
  useToast,
  usePolling,
  useUrlTab,
  type MenuItem,
} from "../../ui";
import { useFetch } from "./hooks";
import { MigrationBanner } from "./Migration";
import { changeGroup, changeTokenQuota, DetailDialogs, resumeAccount, type Ctx } from "./DetailDialogs";
import { OverviewTab, QuotaPick, SessionsTab, UsageTab, WorkspaceTab, type Tab } from "./DetailTabs";
import {
  displayName,
  fmtM,
  groupCounts,
  groupEmpty,
  hhmmOf,
  isAi,
  kindText,
  LIFE_TEXT,
  LIFE_TONE,
  lifeOf,
  nodeOnline,
  nodeStatus,
  QUOTA_BAD_AT,
  QUOTA_WARN_AT,
  quotaMode,
  quotaModeText,
  teamBlock,
  type Dialog,
} from "./model";
import { nodeInfo, tokenQuotaOf } from "./nodeData";
import "./operators.css";

const TABS: Tab[] = ["overview", "sessions", "usage", "workspace"];

export function OperatorDetailPage() {
  const { id = "" } = useParams();
  const token = useAuth().token ?? "";
  const navigate = useNavigate();
  const notify = useToast();
  const [tab, setTab] = useUrlTab(TABS, "overview");
  const [dlg, setDlg] = useState<Dialog | null>(null);
  const [secret, setSecret] = useState<{ title: string; secret: string; hint: string } | null>(null);
  const [rev, setRev] = useState(0);

  const ops = useFetch(() => listOperators(token), [token]);
  const nodesL = useFetch(() => listNodes(token), [token]);
  const groupsL = useFetch(() => listModelGroups(token).then((g) => g.groups ?? [] as ModelGroup[]), [token]);

  const op: ControlPlaneOperator | undefined = ops.data?.find((o) => o.id === id);
  const homeId = op?.home_node_id ?? null;
  const detail = useFetch(
    () => (homeId ? getOperatorNodeDetail(token, id, true) : Promise.resolve(undefined)),
    [id, homeId]
  );
  const mig = usePolling(
    () => getOperatorMigrationStatus(token, { userId: id }).then((r) => r.migration),
    (m) => (m?.state === "running" ? 2000 : 60000),
    [token, id]
  );

  const reloadAll = () => {
    ops.reload();
    nodesL.reload();
    groupsL.reload();
    detail.reload();
    setRev((r) => r + 1);
  };

  // 找不到 / 读取中 / 读取失败 三种页面级状态。
  if (!op) {
    return (
      <div className="dpage">
        <BackLink to="/operators">账号</BackLink>
        {ops.error != null && !ops.data ? (
          <ErrorBar error={ops.error} onRetry={ops.reload} />
        ) : ops.data ? (
          <p className="dnote">未找到账号（user_id: {id}）。可能已被删除，或链接不对。</p>
        ) : (
          <p className="dnote muted">加载中…</p>
        )}
      </div>
    );
  }

  const nodes: ControlPlaneNode[] = nodesL.data ?? [];
  const groups: ModelGroup[] = groupsL.data ?? [];
  const home = nodes.find((n) => n.id === homeId);
  const nodeOk = !!homeId && detail.data !== undefined && !detail.error;
  const info = nodeInfo(detail.data);
  const quota = tokenQuotaOf(detail.data);
  const life = lifeOf(op);
  const migRunning = mig.data?.state === "running";
  const ai = isAi(op);
  const orphan = ai && !op.employee;
  const busyEmployee = ai && (op.employee?.active_runs ?? 0) > 0;
  const blocks = teamBlock(op);

  const ctx: Ctx = {
    token,
    op,
    nodes,
    groups,
    quota: nodeOk ? quota : null,
    detail: detail.data,
    nodeOk,
    home,
    info,
    migRunning,
    reloadAll,
    rev,
    setTab: (t) => setTab(t),
    open: (d) => setDlg(d),
    setSecret,
    notify,
  };

  const moveReason = migRunning
    ? "已有迁移在进行"
    : busyEmployee
      ? "员工还有运行在排队或进行中，先在团队里停掉"
      : undefined;

  // 次要操作集合（spec-A 4.4 / 4.5）。
  const menu: MenuItem[] = [];
  if (!orphan && life !== "active") {
    menu.push({ key: "resume", label: ai ? "恢复员工" : "恢复启用", onSelect: () => void resumeAccount(ctx) });
  }
  if (!ai && life !== "suspended") {
    menu.push({ key: "suspend", label: "停用账号…", onSelect: () => setDlg("suspend") });
  }
  if (!orphan && life !== "archived") {
    menu.push({ key: "archive", label: ai ? "归档员工…" : "归档账号…", onSelect: () => setDlg("archive") });
  }
  if (homeId) {
    menu.push({
      key: "migrate",
      label: "迁移到其它节点…",
      disabled: !!moveReason,
      disabledReason: moveReason,
      onSelect: () => setDlg("migrate"),
    });
    menu.push({ key: "assign-home", label: "仅改归属（不搬数据）…", onSelect: () => setDlg("assign-home") });
  } else {
    menu.push({
      key: "assign",
      label: "分配到节点…",
      disabled: !!moveReason,
      disabledReason: moveReason,
      onSelect: () => setDlg("assign"),
    });
  }
  if (nodeOk) menu.push({ key: "stop", label: "仅停止运行时…", onSelect: () => setDlg("stop") });
  if (homeId) menu.push({ key: "cleanup", label: "清理节点数据…", onSelect: () => setDlg("cleanup") });
  if (ai) {
    menu.push({ key: "delete", label: "删除员工…", danger: true, onSelect: () => setDlg("delete") });
  } else {
    menu.push({
      key: "delete",
      label: "永久删除…",
      danger: true,
      disabled: blocks.length > 0,
      disabledReason: blocks.join(""),
      onSelect: () => setDlg("delete"),
    });
  }

  // 三格：有问题的那格动作按钮变实心。
  const nodeProblem = !homeId || (!!home && !nodeOnline(home));
  const groupProblem = !!op.model_group_id && groups.some((g) => g.id === op.model_group_id && groupEmpty(g));
  const pct = quota?.pct ?? null;
  const quotaProblem = pct != null && pct >= QUOTA_WARN_AT;
  const resetAt = hhmmOf(quota?.resetsAt);

  const currentGroup = groups.find((g) => g.id === op.model_group_id);
  const groupOptions = [
    { value: "", label: "不挂分组（按平台默认分组）" },
    ...groups.map((g) => {
      const c = groupCounts(g);
      return { value: g.id, label: `${g.name}（${groupEmpty(g) ? "空清单" : `claude ${c.claude} / codex ${c.codex}`}）` };
    }),
  ];

  const quotaOptions: { value: "default" | "unlimited" | "custom"; label: string }[] = [
    { value: "default", label: "跟随默认" },
    { value: "unlimited", label: "不限" },
    {
      value: "custom",
      label: quota && quotaMode(quota.setting) === "custom" ? "修改自定义值…" : "自定义…",
    },
  ];

  const team = ai ? (
    op.employee ? (
      <>
        所属空间{" "}
        <Link className="link" to={`/teams/${op.employee.space_id}`}>
          {op.employee.space_name}
        </Link>
      </>
    ) : (
      "所在团队空间已删除"
    )
  ) : op.team && op.team.spaces.length > 0 ? (
    <>
      团队空间{" "}
      {op.team.spaces.map((s, i) => (
        <span key={s.id}>
          {i > 0 && "、"}
          <Link className="link" to={`/teams/${s.id}`}>
            {s.name}
          </Link>
        </span>
      ))}
    </>
  ) : null;

  return (
    <div className="dpage">
      <header className="dhead">
        <BackLink to="/operators">账号</BackLink>
        <h1>{displayName(op)}</h1>
        <StatusMark tone={LIFE_TONE[life]}>{LIFE_TEXT[life]}</StatusMark>
        <span className="muted">{kindText(op)}</span>
        <Copyable value={op.username}>
          {op.username}
        </Copyable>
        <Copyable value={op.id} mono>
          ID {op.id.length > 12 ? `${op.id.slice(0, 8)}…` : op.id}
        </Copyable>
        <span className="dhead-actions">
          <button
            type="button"
            className="btn"
            onClick={() => navigate(`/logs?operator=${encodeURIComponent(op.username)}`)}
          >
            查看日志
          </button>
          {!ai && (
            <button type="button" className="btn" onClick={() => setDlg("reset")}>
              重置密码
            </button>
          )}
          <MoreMenu items={menu} label="更多操作" />
        </span>
      </header>
      {team && <div className="dteam muted">{team}</div>}

      <div className="cells">
        {/* 归属节点 */}
        <section className={`cell${nodeProblem ? " cell-problem" : ""}`} aria-label="归属节点">
          <div className="cell-title">归属节点</div>
          {!homeId ? (
            <>
              <div className="cell-value">未分配</div>
              <div className="cell-sub muted">节点上的数据（额度、工作区、会话）暂不可用</div>
              <button type="button" className="btn btn-primary" disabled={!!moveReason} onClick={() => setDlg("assign")}>
                分配到节点…
              </button>
            </>
          ) : (
            <>
              <div className="cell-value">
                <Link className="link" to={`/nodes/${homeId}`}>
                  {home?.name ?? op.home_node_name ?? homeId}
                </Link>{" "}
                {home ? (
                  <StatusMark tone={nodeStatus(String(home.status)).tone}>{nodeStatus(String(home.status)).label}</StatusMark>
                ) : (
                  <span className="muted">节点未在列表中</span>
                )}
              </div>
              {detail.error != null ? (
                <div className="cell-sub tone-bad">归属节点数据不可用：{friendlyError(detail.error)}</div>
              ) : (
                <div className="cell-sub muted">{moveReason ?? "搬数据，先预检"}</div>
              )}
              <button
                type="button"
                className={nodeProblem ? "btn btn-primary" : "btn"}
                disabled={!!moveReason}
                onClick={() => setDlg("migrate")}
              >
                迁移到其它节点…
              </button>
            </>
          )}
        </section>

        {/* 模型分组 */}
        <section className={`cell${groupProblem ? " cell-problem" : ""}`} aria-label="模型分组">
          <div className="cell-title">模型组</div>
          <div className="cell-value">{currentGroup?.name ?? op.model_group_name ?? "未挂组"}</div>
          {groupsL.error != null && !groupsL.data ? (
            <div className="cell-sub tone-bad">分组读取失败：{friendlyError(groupsL.error)}</div>
          ) : !currentGroup ? (
            <div className="cell-sub muted">按平台默认分组</div>
          ) : groupEmpty(currentGroup) ? (
            <div className="cell-sub tone-warn">该分组两个引擎都是空清单，此账号没有模型可用</div>
          ) : (
            <div className="cell-sub muted">
              claude {groupCounts(currentGroup).claude} · codex {groupCounts(currentGroup).codex}
            </div>
          )}
          <QuotaPick
            label="改分组…"
            value={op.model_group_id ?? ""}
            solid={groupProblem}
            disabled={groupsL.data === undefined}
            options={groupOptions}
            onPick={(v) => {
              if ((v || null) !== (op.model_group_id ?? null)) void changeGroup(ctx, v || null);
            }}
          />
        </section>

        {/* 5 小时额度（节点详情的 token_quota_*，spec-A 4.5） */}
        <section className={`cell${quotaProblem ? " cell-problem" : ""}`} aria-label="5 小时额度">
          <div className="cell-title">5 小时额度</div>
          {!nodeOk ? (
            <div className="cell-value muted">不可用</div>
          ) : !quota ? (
            <div className="cell-value muted">—</div>
          ) : (
            <>
              <div className="cell-value num">{fmtPercent(pct ?? 0)}</div>
              {/* 百分比只在上方大号数字里写一次，条上不再重复 */}
              <Meter label="" value={pct} warnAt={QUOTA_WARN_AT} badAt={QUOTA_BAD_AT} />
              <div className="cell-sub muted">
                {fmtM(quota.used)} / {quota.limit != null ? fmtM(quota.limit) : "不限"}
              </div>
              <div className="cell-sub muted">
                {quotaModeText(quota)}
                {resetAt ? ` · ${resetAt} 重置` : ""}
              </div>
              <QuotaPick
                label="改上限…"
                value={quotaMode(quota.setting)}
                solid={quotaProblem}
                options={quotaOptions}
                onPick={(v) => {
                  if (v === "custom") setDlg("quota-token");
                  else void changeTokenQuota(ctx, v === "default" ? null : 0);
                }}
              />
            </>
          )}
        </section>
      </div>

      <MigrationBanner
        token={token}
        user={op}
        nodes={nodes}
        mig={mig.data}
        onReload={mig.reload}
        onEnded={reloadAll}
      />

      <Tabs
        label="账号分区"
        value={tab}
        onChange={setTab}
        items={[
          { key: "overview", label: "概况" },
          { key: "sessions", label: "会话" },
          { key: "usage", label: "用量" },
          { key: "workspace", label: "工作区" },
        ]}
      />
      <div className="dbody">
        {tab === "overview" && <OverviewTab ctx={ctx} />}
        {tab === "sessions" && <SessionsTab ctx={ctx} />}
        {tab === "usage" && <UsageTab ctx={ctx} />}
        {tab === "workspace" && <WorkspaceTab ctx={ctx} />}
      </div>

      <DetailDialogs ctx={ctx} dlg={dlg} close={() => setDlg(null)} />
      <OneTimeSecret
        open={!!secret}
        title={secret?.title ?? ""}
        secret={secret?.secret ?? ""}
        hint={secret?.hint}
        onSaved={() => setSecret(null)}
      />
    </div>
  );
}

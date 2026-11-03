// 页面主角：哪些团队空间有风险（没有可用 owner / 员工无人能唤醒）。
// 唯一主动作：点一条进详情处理。遗留员工区只做清理（删除已删空间遗留的员工账号）。
import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  deleteOperator,
  listOperators,
  listTeamSpaces,
  type ControlPlaneOperator,
  type TeamSpaceSummary,
} from "../../api";
import { useAuth } from "../../auth";
import { friendlyError } from "../../errors";
import { ErrorBar, ImpactSheet, PageHeader, ReadingLine, StatusMark, Table, usePolling, useToast } from "../../ui";
import type { Column } from "../../ui";
import { costText, tokenText } from "./teamFormat";
import "./teams.css";

const REFRESH_MS = 30_000;

/** 数字员工：档案已随团队空间删除（孤儿员工）时 employee 为空。 */
function isLegacy(o: ControlPlaneOperator): boolean {
  return o.kind === "ai" && !o.employee;
}

function riskMarks(s: TeamSpaceSummary) {
  const marks = [];
  if (s.no_active_owner) marks.push(<StatusMark key="owner" tone="warn">没有可用的 owner</StatusMark>);
  if (s.stuck_employee_count > 0) {
    marks.push(
      <StatusMark key="stuck" tone="warn">{`${s.stuck_employee_count} 个员工无人能唤醒`}</StatusMark>
    );
  }
  if (marks.length === 0) return <StatusMark tone="ok">正常</StatusMark>;
  return <span className="team-marks">{marks}</span>;
}

const isRisky = (s: TeamSpaceSummary) => s.no_active_owner || s.stuck_employee_count > 0;

export function TeamSpacesPage() {
  const token = useAuth().token ?? "";
  const navigate = useNavigate();
  const notify = useToast();
  const spaces = usePolling(() => listTeamSpaces(token), () => REFRESH_MS, [token]);
  const operators = usePolling(() => listOperators(token), () => REFRESH_MS, [token]);

  const [q, setQ] = useState("");
  const [target, setTarget] = useState<ControlPlaneOperator | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const list = spaces.data ?? [];
  const legacy = (operators.data ?? []).filter(isLegacy);
  const needle = q.trim().toLowerCase();
  const shown = needle
    ? list.filter((s) =>
        [s.name, s.slug, ...s.owners.map((o) => o.name)].some((x) => x.toLowerCase().includes(needle))
      )
    : list;

  const sum = (pick: (s: TeamSpaceSummary) => number) => list.reduce((acc, s) => acc + pick(s), 0);
  const loaded = spaces.data !== undefined;
  const riskyCount = list.filter(isRisky).length;
  const failed = sum((s) => s.failed_runs_7d);

  const readout = (
    <ReadingLine
      items={[
        {
          key: "spaces",
          label: "团队空间",
          value: loaded ? (
            <>
              {list.length}{" "}
              <span className="reading-note">
                {riskyCount > 0 ? <span className="tone-warn">{`${riskyCount} 个有风险`}</span> : "没有风险"}
              </span>
            </>
          ) : (
            "—"
          ),
        },
        { key: "employees", label: "数字员工", value: loaded ? sum((s) => s.employee_count) : "—" },
        {
          key: "runs",
          label: "近 7 天运行",
          value: loaded ? (
            <>
              {sum((s) => s.runs_7d)}
              {failed > 0 && <span className="reading-note tone-bad">{`${failed} 次失败`}</span>}
            </>
          ) : (
            "—"
          ),
        },
        { key: "tokens", label: "近 7 天 Token", value: loaded ? tokenText(sum((s) => s.tokens_7d)) : "—" },
        { key: "cost", label: "近 7 天费用（美元）", value: loaded ? costText(sum((s) => s.cost_7d)) : "—" },
        {
          key: "legacy",
          label: "遗留员工",
          value: operators.data ? (
            <>
              {legacy.length}
              {legacy.length > 0 && (
                <button
                  type="button"
                  className="link reading-note"
                  onClick={() => document.getElementById("legacy-employees")?.scrollIntoView({ behavior: "smooth" })}
                >
                  去清理
                </button>
              )}
            </>
          ) : (
            "—"
          ),
        },
      ]}
    />
  );

  const columns: Column<TeamSpaceSummary>[] = [
    {
      key: "name",
      title: "空间",
      priority: 1,
      render: (s) => (
        <>
          <span className="team-name">{s.name}</span>
          <span className="muted team-sub">{s.owners.length ? s.owners.map((o) => o.name).join("、") : "无 owner"}</span>
        </>
      ),
    },
    { key: "status", title: "状态", priority: 2, render: (s) => riskMarks(s) },
    { key: "members", title: "成员", align: "right", priority: 3, render: (s) => s.member_count },
    { key: "employees", title: "数字员工", align: "right", priority: 3, render: (s) => s.employee_count },
    {
      key: "runs",
      title: "近 7 天运行",
      align: "right",
      priority: 3,
      render: (s) => (
        <>
          {s.runs_7d}
          {s.failed_runs_7d > 0 && <span className="tone-bad">{`（${s.failed_runs_7d} 失败）`}</span>}
        </>
      ),
    },
    { key: "tokens", title: "近 7 天 Token", align: "right", priority: 3, render: (s) => tokenText(s.tokens_7d) },
    { key: "cost", title: "近 7 天费用", align: "right", priority: 4, render: (s) => costText(s.cost_7d) },
  ];

  const legacyColumns: Column<ControlPlaneOperator>[] = [
    {
      key: "name",
      title: "员工",
      render: (o) => <Link to={`/operators/${o.id}`}>{o.display_name || o.username}</Link>,
    },
    { key: "username", title: "登录名", render: (o) => <span className="mono">{o.username}</span> },
    { key: "node", title: "节点", render: (o) => o.home_node_name || "—" },
    {
      key: "act",
      title: "",
      align: "right",
      render: (o) => (
        <button
          type="button"
          className="btn tone-bad"
          onClick={() => {
            setErr(null);
            setTarget(o);
          }}
        >
          删除
        </button>
      ),
    },
  ];

  const targetName = target ? target.display_name || target.username : "";

  async function doDelete() {
    if (!target) return;
    setBusy(true);
    setErr(null);
    try {
      await deleteOperator(token, target.id);
      notify({ text: "已删除遗留账号" });
      setTarget(null);
      operators.reload();
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setBusy(false);
    }
  }

  function closeSheet() {
    if (busy) return;
    setTarget(null);
    setErr(null);
  }

  return (
    <div className="team-page">
      <PageHeader
        title="团队空间"
        count={loaded ? list.length : undefined}
        readout={readout}
        actions={
          <button
            type="button"
            className="btn"
            onClick={() => {
              spaces.reload();
              operators.reload();
            }}
          >
            刷新
          </button>
        }
      />

      {spaces.error ? <ErrorBar error={spaces.error} onRetry={spaces.reload} /> : null}

      <div className="team-toolbar">
        <input
          className="input team-search"
          placeholder="搜索空间 / owner"
          aria-label="搜索团队空间"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <span className="muted">{needle ? `筛出 ${shown.length} / ${list.length}` : `共 ${list.length} 个`}</span>
      </div>

      {(loaded || !spaces.error) && (
        <Table<TeamSpaceSummary>
          label="团队空间列表"
          columns={columns}
          rows={spaces.data ? shown : undefined}
          rowKey={(s) => s.id}
          onRowClick={(s) => navigate(`/teams/${s.id}`)}
          loading={spaces.loading}
          emptyText={list.length === 0 ? "暂无团队空间。" : "没有符合条件的团队空间。"}
        />
      )}

      {legacy.length > 0 && (
        <section className="team-legacy" id="legacy-employees">
          <div className="team-block-head">
            <h2>遗留员工</h2>
            <span className="muted">已删空间遗留的数字员工</span>
          </div>
          <p className="muted">团队空间删除后，这些员工的 Linux 用户和工位还在节点上，需要手动清理。</p>
          <Table<ControlPlaneOperator>
            label="遗留员工列表"
            columns={legacyColumns}
            rows={legacy}
            rowKey={(o) => o.id}
            emptyText=""
          />
        </section>
      )}

      <ImpactSheet
        open={!!target}
        title="删除遗留的数字员工账号"
        onClose={closeSheet}
        busy={busy}
        who={target ? `${targetName}（数字员工）` : ""}
        what={target?.home_node_name ? `节点 ${target.home_node_name} 上的 Linux 用户和工位` : "节点上的 Linux 用户和工位"}
        undo="不能撤回"
        now={busy ? "处理中" : "未开始"}
        confirmName={target ? targetName : undefined}
        error={err}
        primary={{ label: "确认删除", danger: true, onClick: doDelete }}
      >
        <p>{`将删除 ${targetName}：节点上的 Linux 用户和工位一并清除，不可恢复。`}</p>
      </ImpactSheet>
    </div>
  );
}

// 账号详情的分区：概况 / 会话 / 用量 / 工作区（spec-A 4.9、4.10）。切换分区替换地址里的 tab。
import { useState } from "react";
import { Link } from "react-router-dom";
import {
  doctorOperatorNode,
  getOperatorNodeUsage,
  listOperatorNodeSessions,
  provisionOperatorNode,
} from "../../api";
import { friendlyError } from "../../errors";
import { enumLabel } from "../../labels";
import { Copyable, ErrorBar, Meter, RelTime, Segmented, StatusMark, Switch, Table, useToast, type Column } from "../../ui";
import { useFetch } from "./hooks";
import { changeWorkspaceQuota, type Ctx } from "./DetailDialogs";
import {
  fmtBytes,
  fmtCost,
  fmtM,
  fmtTokensFixed,
  hhmmOf,
  isAi,
  lastLoginOf,
  type Operator,
  QUOTA_BAD_AT,
  QUOTA_WARN_AT,
  quotaMode,
  sessionsOf,
} from "./model";
import { doctorOf, nodeWorkspaces, sessionPage, usageOf, type DoctorCheck } from "./nodeData";

export type Tab = "overview" | "sessions" | "usage" | "workspace";

export function engineLabel(e: string | null | undefined): string {
  const v = String(e ?? "").trim();
  if (!v) return "未知";
  if (v === "claude" || v === "cc-mgr") return "Claude Code";
  if (v === "codex") return "Codex";
  if (v === "oneshot") return "记账";
  return v;
}

const NODE_UNAVAILABLE = "归属节点不可用，无法读取。";

// ---------- 概况 ----------
export function OverviewTab({ ctx }: { ctx: Ctx }) {
  const { op } = ctx;
  return (
    <div className="dtab">
      {!op.home_node_id && (
        <p className="dnote">这个账号还没有分配归属节点，节点上的数据（额度、工作区、会话）暂不可用。</p>
      )}
      {isAi(op) && <EmployeeInfo op={op} />}
      <RunningSessions ctx={ctx} />
      <IsolationBlock ctx={ctx} />
      <IdentityBlock op={op} />
      <UsageSummary ctx={ctx} />
    </div>
  );
}

function EmployeeInfo({ op }: { op: Operator }) {
  const e = op.employee;
  if (!e) {
    return (
      <section className="dsec">
        <h2>数字员工</h2>
        <p className="dnote">所在团队空间已删除，只剩节点上的 Linux 用户和工位，删除即清理。</p>
      </section>
    );
  }
  const access = { private: "仅自己", members: "指定成员", space: "整个团队空间" } as Record<string, string>;
  return (
    <section className="dsec">
      <h2>数字员工</h2>
      <dl className="kv">
        <dt>所属空间</dt>
        <dd>
          <Link className="link" to={`/teams/${e.space_id}`}>
            {e.space_name}
          </Link>
        </dd>
        <dt>所有者</dt>
        <dd>
          {e.owner_name}
          {!e.owner_ok && <span className="tone-bad"> · 所有者已停用</span>}
        </dd>
        <dt>引擎 / 模型</dt>
        <dd>
          {engineLabel(e.engine)} · {e.model || "—"}
        </dd>
        <dt>Access</dt>
        <dd>{access[e.access] ?? enumLabel(e.access)}</dd>
        <dt>员工状态</dt>
        <dd>{e.state === "archived" ? "已归档" : "正常"}</dd>
        <dt>最近运行</dt>
        <dd>{e.last_run_at ? <RelTime value={e.last_run_at} /> : "从未运行"}</dd>
        <dt>进行中运行</dt>
        <dd className="num">{e.active_runs}</dd>
      </dl>
      {!e.owner_ok && (
        <p className="dnote tone-warn">所有者已停用或已不在这个空间，没人能唤醒它，到「团队空间」页转交。</p>
      )}
    </section>
  );
}

function RunningSessions({ ctx }: { ctx: Ctx }) {
  const { op, nodeOk } = ctx;
  const sessions = useFetch(
    () => (nodeOk ? listOperatorNodeSessions(ctx.token, op.id, { limit: 50, offset: 0 }) : Promise.resolve(null)),
    [op.id, nodeOk, ctx.rev]
  );
  const running = sessions.data ? sessionPage(sessions.data).list.filter((s) => s.status === "running") : [];
  const count = nodeOk ? (sessionsOf(op) ?? running.length) : null;
  return (
    <section className="dsec">
      <div className="dsec-head">
        <h2>
          运行中的会话{count != null && <span className="dcount">{count}</span>}
        </h2>
        <button
          type="button"
          className="btn"
          disabled={!nodeOk || ctx.migRunning}
          title={ctx.migRunning ? "迁移进行中" : undefined}
          onClick={() => ctx.open("stop")}
        >
          停止运行时
        </button>
      </div>
      {!nodeOk ? (
        <p className="dnote">{NODE_UNAVAILABLE}</p>
      ) : sessions.error ? (
        <ErrorBar error={sessions.error} onRetry={sessions.reload} />
      ) : running.length === 0 ? (
        <p className="dnote">当前没有运行中的会话。</p>
      ) : (
        <ul className="dlist">
          {running.slice(0, 6).map((s, i) => (
            <li key={s.resume_id ?? i}>
              <span className="grow">{s.workspace || "—"}</span>
              <span className="muted">{engineLabel(s.engine)}</span>
              <RelTime value={s.updated_at} />
            </li>
          ))}
          {running.length > 6 && (
            <li>
              <button type="button" className="link" onClick={() => ctx.setTab("sessions")}>
                全部会话 →
              </button>
            </li>
          )}
        </ul>
      )}
    </section>
  );
}

function IsolationBlock({ ctx }: { ctx: Ctx }) {
  const { op, nodeOk, info } = ctx;
  const notify = useToast();
  const [checks, setChecks] = useState<DoctorCheck[] | null>(null);
  const [busy, setBusy] = useState<"doctor" | "fix" | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const doctor = async () => {
    setBusy("doctor");
    setErr(null);
    try {
      const r = await doctorOperatorNode(ctx.token, op.id);
      setChecks(doctorOf(r));
      notify({ text: "Doctor 检查完成" });
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setBusy(null);
    }
  };
  const fix = async () => {
    setBusy("fix");
    try {
      await provisionOperatorNode(ctx.token, op.id);
      notify({ text: "目录权限修复完成" });
      ctx.reloadAll();
    } catch (e) {
      notify({ tone: "error", text: friendlyError(e) });
    } finally {
      setBusy(null);
    }
  };
  const failing = checks?.filter((c) => !c.ok) ?? [];

  return (
    <section className="dsec">
      <h2>Linux 用户隔离</h2>
      <dl className="kv">
        <dt>GID</dt>
        <dd className="mono">{op.unix_gid ?? "-"}</dd>
        <dt>HOME 目录</dt>
        <dd className="mono">{info.homeDir ?? (nodeOk ? "-" : "不可用")}</dd>
      </dl>
      <div className="dsec-actions">
        <button type="button" className="btn" disabled={!nodeOk || busy != null} onClick={() => void doctor()}>
          {busy === "doctor" ? "检查中…" : "运行 Doctor"}
        </button>
        <button
          type="button"
          className="btn"
          disabled={!nodeOk || busy != null}
          title="Doctor 只读检查；修复会重设目录属主和 mode"
          onClick={() => void fix()}
        >
          {busy === "fix" ? "修复中…" : "修复目录权限"}
        </button>
      </div>
      {err && <p className="step-error">■ {err}</p>}
      <p className="dnote">
        {checks === null
          ? "尚未运行"
          : failing.length === 0
            ? "全部通过"
            : failing.map((c) => (
                <span key={c.name} className="sheet-line tone-bad">
                  ■ {c.name}：{c.detail}
                </span>
              ))}
      </p>
    </section>
  );
}

function IdentityBlock({ op }: { op: Operator }) {
  return (
    <section className="dsec">
      <h2>身份</h2>
      <dl className="kv">
        <dt>类型</dt>
        <dd>{isAi(op) ? "数字员工" : "真人"}</dd>
        <dt>登录名</dt>
        <dd>
          <Copyable value={op.username}>
            {op.username}
          </Copyable>
        </dd>
        <dt>Unix 用户</dt>
        <dd>{op.unix_user ? <Copyable value={op.unix_user} mono>{op.unix_user}</Copyable> : "未 provision"}</dd>
        {op.unix_user && (
          <>
            <dt>UID</dt>
            <dd className="mono">{op.unix_uid ?? "-"}</dd>
          </>
        )}
        <dt>ID</dt>
        <dd>
          <Copyable value={op.id} mono>
            {op.id.length > 12 ? `${op.id.slice(0, 12)}…` : op.id}
          </Copyable>
        </dd>
        <dt>创建于</dt>
        <dd>{op.created_at ? <RelTime value={op.created_at} /> : "—"}</dd>
        {!isAi(op) && (
          <>
            <dt>最近登录</dt>
            <dd>{lastLoginOf(op) ? <RelTime value={lastLoginOf(op)} /> : "从未登录"}</dd>
          </>
        )}
      </dl>
    </section>
  );
}

function UsageSummary({ ctx }: { ctx: Ctx }) {
  const { quota, nodeOk, info } = ctx;
  const week = useFetch(
    () => (nodeOk ? getOperatorNodeUsage(ctx.token, ctx.op.id, 7) : Promise.resolve(null)),
    [ctx.op.id, nodeOk, ctx.rev]
  );
  const daily = week.data ? usageOf(week.data).daily : [];
  const reset = hhmmOf(quota?.resetsAt);
  return (
    <section className="dsec">
      <div className="dsec-head">
        <h2>用量</h2>
        <button type="button" className="link" onClick={() => ctx.setTab("usage")}>
          详细用量 →
        </button>
      </div>
      <div className="usage-rows">
        <div>
          <span className="muted">5 小时 Token</span>
          {!nodeOk ? (
            <span>不可用</span>
          ) : quota ? (
            <>
              <span className="num">
                {fmtM(quota.used)} / {quota.limit != null ? fmtM(quota.limit) : "不限"}
              </span>
              {quota.pct == null ? "—" : <Meter value={quota.pct} warnAt={QUOTA_WARN_AT} badAt={QUOTA_BAD_AT} />}
              <span className="muted">{reset ? `${reset} 重置` : "按最近 5 小时滚动统计"}</span>
            </>
          ) : (
            <span>—</span>
          )}
        </div>
        <div>
          <span className="muted">工作区占用</span>
          {!nodeOk ? (
            <span>不可用</span>
          ) : (
            <>
              <span className="num">
                {fmtBytes(info.workspaceUsedBytes)} / {info.workspaceQuotaShown != null ? fmtBytes(info.workspaceQuotaShown) : "不限"}
              </span>
              {info.workspaceUsedPct == null ? "—" : <Meter value={info.workspaceUsedPct} />}
            </>
          )}
        </div>
        <div>
          <span className="muted">近 7 天</span>
          {!nodeOk ? (
            <span>不可用</span>
          ) : week.error ? (
            <span className="tone-bad">■ 读取失败</span>
          ) : daily.length === 0 ? (
            <span className="muted">节点没有返回近 7 天用量</span>
          ) : (
            <ul className="daily-bars">
              {daily.map((d) => (
                <li key={d.day} title={`${d.day}: ${d.total.toLocaleString("zh-CN")} Token`}>
                  <i style={{ height: `${maxPct(daily, d.total)}%` }} />
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}

function maxPct(list: { total: number }[], v: number): number {
  const max = Math.max(1, ...list.map((x) => x.total));
  return Math.round((v / max) * 100);
}

// ---------- 会话 ----------
export function SessionsTab({ ctx }: { ctx: Ctx }) {
  const [includePh, setIncludePh] = useState(false);
  const [page, setPage] = useState(0);
  const { op, nodeOk } = ctx;
  const PAGE = 50;
  const data = useFetch(
    () =>
      nodeOk
        ? listOperatorNodeSessions(ctx.token, op.id, { limit: PAGE, offset: page * PAGE, includePlaceholders: includePh })
        : Promise.resolve(null),
    [op.id, nodeOk, page, includePh, ctx.rev]
  );
  const page_ = data.data ? sessionPage(data.data) : null;
  const total = page_?.total ?? null;
  const rows = page_?.list ?? [];

  const cols: Column<(typeof rows)[number]>[] = [
    {
      key: "id",
      title: "会话 ID",
      render: (s) => (s.resume_id ? <Copyable value={s.resume_id} mono>{s.resume_id.slice(0, 16)}</Copyable> : "未建立"),
    },
    { key: "engine", title: "引擎", render: (s) => engineLabel(s.engine) },
    { key: "ws", title: "工作区", render: (s) => s.workspace || "—" },
    {
      key: "status",
      title: "状态",
      render: (s) =>
        s.status === "running" ? (
          <StatusMark tone="busy">运行中</StatusMark>
        ) : s.status === "interrupted" ? (
          <StatusMark tone="off">已中断</StatusMark>
        ) : (
          <StatusMark tone="off">空闲</StatusMark>
        ),
    },
    { key: "upd", title: "最后更新", render: (s) => <RelTime value={s.updated_at} /> },
  ];

  return (
    <div className="dtab">
      <div className="dsec-head">
        <h2>
          会话
          {total != null && (
            <span className="dcount">
              共 {total} 条，第 {page + 1} 页，每页 {PAGE} 条
            </span>
          )}
        </h2>
        <label className="inline-switch">
          显示占位记录
          <Switch
            label="显示占位记录"
            checked={includePh}
            onChange={(v) => {
              setIncludePh(v);
              setPage(0);
            }}
          />
        </label>
        <button type="button" className="btn" onClick={data.reload} disabled={data.loading}>
          刷新
        </button>
      </div>
      {!nodeOk ? (
        <p className="dnote">{NODE_UNAVAILABLE}</p>
      ) : (
        <>
          {data.error != null && <ErrorBar error={data.error} onRetry={data.reload} />}
          <Table
            label="会话列表"
            columns={cols}
            rows={data.error != null && !data.data ? undefined : rows}
            rowKey={(s) => s.resume_id ?? `${s.updated_at}-${s.engine}-${s.workspace}`}
            loading={data.loading}
            emptyText={includePh ? "节点未返回会话" : "这个账号还没有跑过的会话"}
            error={data.error && !data.data ? data.error : undefined}
            onRetry={data.reload}
          />
          <div className="pager">
            <button type="button" className="btn" disabled={page === 0} onClick={() => setPage(page - 1)}>
              上一页
            </button>
            <button
              type="button"
              className="btn"
              disabled={total == null || (page + 1) * PAGE >= total}
              onClick={() => setPage(page + 1)}
            >
              下一页
            </button>
          </div>
        </>
      )}
    </div>
  );
}

// ---------- 用量 ----------
const RANGES = [
  { value: "7", label: "近 7 天" },
  { value: "30", label: "近 30 天" },
  { value: "90", label: "近 90 天" },
] as const;

export function UsageTab({ ctx }: { ctx: Ctx }) {
  const [days, setDays] = useState<"7" | "30" | "90">("30");
  const { op, nodeOk } = ctx;
  const data = useFetch(
    () => (nodeOk ? getOperatorNodeUsage(ctx.token, op.id, Number(days)) : Promise.resolve(null)),
    [op.id, nodeOk, days, ctx.rev]
  );
  const u = data.data ? usageOf(data.data) : null;

  const turnCols: Column<NonNullable<typeof u>["recentTurns"][number]>[] = [
    { key: "t", title: "时间", render: (t) => (t.created_at ? <RelTime value={t.created_at} /> : "—") },
    { key: "s", title: "状态", render: (t) => enumLabel(t.status) },
    { key: "m", title: "模型", render: (t) => t.model ?? "—" },
    { key: "i", title: "input", align: "right", render: (t) => t.input?.toLocaleString("zh-CN") ?? "—" },
    { key: "o", title: "output", align: "right", render: (t) => t.output?.toLocaleString("zh-CN") ?? "—" },
    { key: "cr", title: "缓存命中", align: "right", render: (t) => t.cacheRead?.toLocaleString("zh-CN") ?? "—" },
    { key: "cw", title: "缓存写入", align: "right", render: (t) => t.cacheWrite?.toLocaleString("zh-CN") ?? "—" },
    { key: "c", title: "cost", align: "right", render: (t) => fmtCost(t.cost) },
  ];

  return (
    <div className="dtab">
      <div className="dsec-head">
        <h2>用量汇总</h2>
        <Segmented label="时间范围" value={days} options={RANGES.map((r) => ({ ...r }))} onChange={(v) => setDays(v as "7" | "30" | "90")} />
        <button type="button" className="btn" onClick={data.reload} disabled={data.loading}>
          刷新用量
        </button>
      </div>
      {!nodeOk ? (
        <p className="dnote">{NODE_UNAVAILABLE}</p>
      ) : data.error != null && !data.data ? (
        <ErrorBar error={`单账号用量不可用：${friendlyError(data.error)}`} onRetry={data.reload} />
      ) : u ? (
        <>
          <div className="stat-row">
            <div>
              <span className="muted">总 Token</span>
              <span className="readout-num">{fmtTokensFixed(u.totalTokens ?? 0)}</span>
            </div>
            <div>
              <span className="muted">费用</span>
              <span className="readout-num">{fmtCost(u.cost)}</span>
            </div>
            <div>
              <span className="muted">turns</span>
              <span className="readout-num">{u.turns ?? "—"}</span>
              <span className="muted">其中有用量记录 {u.turnsWithUsage ?? "—"}</span>
            </div>
          </div>
          <dl className="kv kv-wide">
            <dt>input</dt>
            <dd className="num">{u.input?.toLocaleString("zh-CN") ?? "—"}</dd>
            <dt>output</dt>
            <dd className="num">{u.output?.toLocaleString("zh-CN") ?? "—"}</dd>
            <dt>缓存命中</dt>
            <dd className="num">{u.cacheRead?.toLocaleString("zh-CN") ?? "—"}</dd>
            <dt>缓存写入</dt>
            <dd className="num">{u.cacheWrite?.toLocaleString("zh-CN") ?? "—"}</dd>
          </dl>
          <h2 className="dsub">按日趋势</h2>
          {u.daily.length === 0 ? (
            <p className="dnote">节点未返回日趋势</p>
          ) : (
            <ul className="daily-bars daily-wide">
              {u.daily.map((d) => (
                <li key={d.day} title={`${d.day}: ${d.total.toLocaleString("zh-CN")} Token`}>
                  <i style={{ height: `${maxPct(u.daily, d.total)}%` }} />
                  <span className="daily-label">{d.day.slice(5)}</span>
                </li>
              ))}
            </ul>
          )}
          <h2 className="dsub">最近 turns</h2>
          <Table
            label="最近 turns"
            columns={turnCols}
            rows={u.recentTurns}
            rowKey={(t) => `${t.created_at ?? ""}-${t.model ?? ""}-${t.input ?? 0}`}
            emptyText="节点未返回 turn 记录"
          />
        </>
      ) : (
        <p className="dnote muted">加载中…</p>
      )}
    </div>
  );
}

// ---------- 工作区 ----------
export function WorkspaceTab({ ctx }: { ctx: Ctx }) {
  const { op, nodeOk, info } = ctx;
  // 工作区列表随节点详情一起读（契约：getOperatorNodeDetail.workspaces）。
  const list = nodeOk ? nodeWorkspaces(ctx.detail) : [];
  const setting = info.workspaceQuotaBytes;
  const mode = quotaMode(setting);
  const quotaText =
    mode === "default"
      ? info.workspaceQuotaShown != null
        ? `跟随默认 · ${fmtBytes(info.workspaceQuotaShown)}`
        : "跟随默认"
      : mode === "unlimited"
        ? "不限"
        : `自定义 ${fmtBytes(setting)}`;

  const cols: Column<(typeof list)[number]>[] = [
    { key: "n", title: "名称", render: (w) => w.name || "—" },
    { key: "p", title: "路径", render: (w) => <span className="mono path-cell" title={w.path}>{w.path || "—"}</span> },
    { key: "u", title: "占用", align: "right", render: (w) => fmtBytes(w.usage) },
    { key: "c", title: "创建时间", render: (w) => (w.created_at ? <RelTime value={w.created_at} /> : "—") },
  ];

  return (
    <div className="dtab">
      <div className="dsec-head">
        <h2>
          工作区{nodeOk && <span className="dcount">{list.length}</span>}
        </h2>
        <span className="muted">工作区配额 {nodeOk ? quotaText : "不可用"}</span>
        {nodeOk && (
          <QuotaPick
            label="改配额"
            value={mode}
            options={[
              { value: "default", label: "跟随默认" },
              { value: "unlimited", label: "不限" },
              { value: "custom", label: mode === "custom" ? "修改自定义值…" : "自定义…" },
            ]}
            onPick={(v) => {
              if (v === "custom") ctx.open("quota-workspace");
              else void changeWorkspaceQuota(ctx, v === "default" ? null : 0);
            }}
          />
        )}
        {!isAi(op) && (
          <button type="button" className="btn" disabled={!nodeOk} onClick={() => ctx.open("workspace")}>
            代建工作区
          </button>
        )}
      </div>
      {!nodeOk ? (
        <p className="dnote">{NODE_UNAVAILABLE}</p>
      ) : (
        <Table
          label="工作区列表"
          columns={cols}
          rows={list}
          rowKey={(w) => `${w.name}|${w.path}`}
          emptyText="节点未返回工作区"
        />
      )}
    </div>
  );
}

/** 小下拉：改额度 / 配额用。和 MoreMenu 同一套菜单样式。 */
export function QuotaPick<T extends string>({
  label,
  value,
  options,
  onPick,
  disabled,
  solid,
}: {
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onPick: (v: T) => void;
  disabled?: boolean;
  solid?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <span className="more">
      <button
        type="button"
        className={solid ? "btn btn-primary" : "btn"}
        disabled={disabled}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        data-current={value}
      >
        {label}
      </button>
      {open && (
        <span className="menu" role="menu">
          {options.map((o) => (
            <button
              key={o.value}
              type="button"
              role="menuitem"
              className="menu-item"
              onClick={() => {
                setOpen(false);
                onPick(o.value);
              }}
            >
              <span>{o.label}</span>
            </button>
          ))}
        </span>
      )}
    </span>
  );
}

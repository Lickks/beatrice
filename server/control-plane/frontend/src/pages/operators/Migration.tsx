// 迁移：影响单（迁移 / 拖拽迁移共用，spec-A 4.6）与迁移横条（所有分区可见，spec-A 4.8）。
import { useEffect, useRef, useState } from "react";
import {
  cancelOperatorMigration,
  cleanupMigratedSource,
  discardMigrationStaging,
  planOperatorMigration,
  startOperatorMigration,
  type ControlPlaneNode,
  type MigrationPlan,
  getNodeRuntimeSnapshot,
  type OperatorMigration,
} from "../../api";
import { friendlyError } from "../../errors";
import { fmtDateTime, fmtTime, parseTime } from "../../format";
import { enumLabel } from "../../labels";
import { ImpactSheet, RelTime, StatusMark, useToast, usePersistedState, type Precheck } from "../../ui";
import {
  CANCELLABLE_PHASES,
  displayName,
  fmtBytes,
  kindText,
  nodeNameOf,
  nodeStatus,
  phaseText,
  sessionsOf,
  type Operator,
} from "./model";
import { accountLiveCount, freeDiskBytes } from "./nodeData";

/** 节点选择下面的状态提示（spec-A 4.6「节点状态提示」，所有节点选择共用）。 */
export function nodeHint(n: ControlPlaneNode | undefined): string | null {
  if (!n) return null;
  const s = String(n.status);
  if (["online", "healthy", "ready"].includes(s)) return null;
  if (s === "degraded") return "该节点状态异常，分配前请确认运行情况。";
  if (s === "offline") return "该节点当前离线，分配后用户将暂时无法连接。";
  return "该节点状态未知，分配前请确认运行情况。";
}

const SPEC_NOTE =
  "先在后台预拷贝，这段时间用户照常可用；最后切换时账号会断开一两分钟，正在跑的任务会被停掉，请先通知用户。迁完客户端自动连到新节点，源节点数据会保留，确认无误后再清理。";

const ONLINE = ["online", "healthy", "ready"];
const GIB = 1024 ** 3;
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/**
 * 预检逐项（契约 planOperatorMigration）：源节点、目标节点、账号目录、目标磁盘、运行中会话；
 * blockers / warnings 原文照列。live：源节点快照里该账号的运行中会话数（undefined = 读取中，null = 未采集）。
 */
function precheckOf(plan: MigrationPlan, live: number | null | undefined): Precheck[] {
  const src = plan.source_node as ControlPlaneNode | undefined;
  const tgt = plan.target_node as ControlPlaneNode | undefined;
  const out: Precheck[] = [];

  const srcOk = !!src && ONLINE.includes(String(src.status));
  out.push({
    text: `源节点 ${src?.name ?? plan.source_node_id}：${src ? nodeStatus(String(src.status)).label : "未知"}${
      src?.last_heartbeat_at ? `，心跳 ${fmtTime(src.last_heartbeat_at)}` : ""
    }`,
    tone: srcOk ? "ok" : "bad",
  });

  const synced = !!tgt && tgt.desired_config_revision != null && tgt.desired_config_revision === tgt.applied_config_revision;
  const tgtOk = !!tgt && ONLINE.includes(String(tgt.status)) && synced;
  const ver = tgt?.server_version ?? tgt?.version;
  out.push({
    text: `目标节点 ${tgt?.name ?? plan.target_node_id}：${tgt ? nodeStatus(String(tgt.status)).label : "未知"}，${
      synced ? "配置已同步" : "配置未同步"
    }${ver ? ` · 版本 ${ver}` : ""}`,
    tone: tgtOk ? "ok" : "bad",
  });

  const sr = text(plan.source_operators_root);
  const tr = text(plan.target_operators_root);
  if (!sr || !tr) out.push({ text: "账号目录：节点检查未通过，尚未检查", tone: "warn" });
  else if (sr === tr) out.push({ text: "两节点账号目录一致，续聊不受影响", tone: "ok" });
  else out.push({ text: "两节点账号目录不一致，续聊可能受影响", tone: "warn" });

  const free = freeDiskBytes(tgt);
  const need = num(plan.user_bytes);
  if (free == null || need == null) out.push({ text: "没能检查磁盘空间，请自行确认目标节点空间充足", tone: "warn" });
  else if (free < need + GIB) out.push({ text: "目标节点磁盘不够（要放一份账号数据，迁完还得剩 1 GB）", tone: "bad" });
  else out.push({ text: `账号数据约 ${fmtBytes(need)}，空间充足`, tone: "ok" });

  if (live === null) out.push({ text: "运行中会话未采集；最后切换时正在跑的任务会被停掉", tone: "warn" });
  else if (typeof live === "number" && live > 0)
    out.push({ text: `运行中会话 ${live} 个，最后切换时会被停掉，请先通知用户`, tone: "warn" });
  else if (typeof live === "number") out.push({ text: "运行中会话：无", tone: "ok" });

  for (const b of plan.blockers ?? []) out.push({ text: b, tone: "bad" });
  for (const w of plan.warnings ?? []) out.push({ text: w, tone: "warn" });
  return out;
}

/** 迁移影响单：选目标 → 自动预检 → 开始。预检未通过、预检中、已有迁移或员工忙时不能开始。 */
export function MigrationSheet({
  token,
  user,
  nodes,
  running,
  initialTarget,
  onClose,
  onStarted,
}: {
  token: string;
  user: Operator;
  nodes: ControlPlaneNode[];
  /** 这个账号已有迁移在进行中 */
  running: boolean;
  initialTarget?: string;
  onClose: () => void;
  onStarted: () => void;
}) {
  const notify = useToast();
  const [target, setTarget] = useState(initialTarget ?? "");
  const [plan, setPlan] = useState<MigrationPlan | null>(null);
  const [planning, setPlanning] = useState(false);
  const [planError, setPlanError] = useState<string | null>(null);
  const [planTick, setPlanTick] = useState(0);
  const [live, setLive] = useState<number | null | undefined>(undefined);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);

  const targets = nodes.filter((n) => n.id !== user.home_node_id);
  const targetNode = nodes.find((n) => n.id === target);
  const busyEmployee = user.kind === "ai" ? (user.employee?.active_runs ?? 0) : 0;

  useEffect(() => {
    if (!target) {
      setPlan(null);
      setPlanError(null);
      return;
    }
    let alive = true;
    setPlanning(true);
    setPlanError(null);
    planOperatorMigration(token, user.id, target).then(
      (p) => {
        if (alive) {
          setPlan(p);
          setLive(undefined);
          getNodeRuntimeSnapshot(token, p.source_node_id).then(
            (snap) => {
              if (alive) setLive(accountLiveCount(snap, user.id));
            },
            () => {
              if (alive) setLive(null);
            }
          );
        }
      },
      (e) => {
        if (alive) {
          setPlan(null);
          setPlanError(friendlyError(e));
        }
      }
    ).finally(() => {
      if (alive) setPlanning(false);
    });
    return () => {
      alive = false;
    };
  }, [token, user.id, target, planTick]);

  const sessions = sessionsOf(user);
  const blockers = plan?.blockers ?? [];
  const pre = plan ? precheckOf(plan, live) : [];

  const canStart =
    !!target && !!plan && !planning && blockers.length === 0 && !running && busyEmployee === 0 && !starting;

  const start = async () => {
    setStarting(true);
    setStartError(null);
    try {
      await startOperatorMigration(token, user.id, target);
      notify({ text: "迁移已启动" });
      onStarted();
      onClose();
    } catch (e) {
      setStartError(friendlyError(e));
    } finally {
      setStarting(false);
    }
  };

  const src = nodeNameOf(nodes, user.home_node_id, user.home_node_name);
  const hint = nodeHint(targetNode);
  const blockText = busyEmployee > 0
    ? `这个数字员工还有 ${busyEmployee} 个运行在排队或进行中，不能迁移，先在团队里停掉。`
    : running
      ? "已有一个迁移在进行中，等它结束后再发起新的。"
      : null;

  return (
    <ImpactSheet
      open
      title={`迁移 ${user.username} 到其它节点`}
      onClose={onClose}
      busy={starting}
      who={`${displayName(user)}（${kindText(user)}）· 运行中会话 ${sessions ?? "未采集"}`}
      what={
        <>
          账号数据 {plan ? fmtBytes(plan.user_bytes) : "未检查"} · {src} →{" "}
          <select
            className="input"
            aria-label="目标节点"
            value={target}
            disabled={starting}
            onChange={(e) => setTarget(e.target.value)}
          >
            <option value="">选择目标节点 ▾</option>
            {targets.map((n) => (
              <option key={n.id} value={n.id}>
                {n.name} · {nodeStatus(String(n.status)).label}
              </option>
            ))}
          </select>
          {hint && <span className="step-hint">{hint}</span>}
        </>
      }
      undo="预拷贝阶段可取消；冻结开始后不可"
      now={starting ? "处理中" : planning ? "预检中" : "未开始"}
      precheck={pre}
      error={startError}
      primary={{ label: "开始迁移", onClick: () => void start(), disabled: !canStart }}
    >
      <p>{SPEC_NOTE}</p>
      {!target && <p className="muted">选择目标节点后自动预检。</p>}
      {planning && <p className="muted">预检中…</p>}
      {planError && (
        <p className="step-error">
          ■ {planError}{" "}
          <button type="button" className="link" onClick={() => setPlanTick((t) => t + 1)}>
            重新预检
          </button>
        </p>
      )}
      {plan && !planning && (
        <p>{blockers.length > 0 ? "预检未通过，不能开始迁移。" : "预检通过，可以开始迁移。"}</p>
      )}
      {blockText && <p className="step-error">■ {blockText}</p>}
    </ImpactSheet>
  );
}

const TERMINAL_HIDE_MS = 3 * 24 * 3600 * 1000;

/** 迁移横条：账号有迁移记录时显示在详情的所有分区之上（spec-A 4.8）。 */
export function MigrationBanner({
  token,
  user,
  nodes,
  mig,
  onReload,
  onEnded,
}: {
  token: string;
  user: Operator;
  nodes: ControlPlaneNode[];
  mig: OperatorMigration | null | undefined;
  onReload: () => void;
  onEnded: () => void;
}) {
  const notify = useToast();
  const [hidden, setHidden] = usePersistedState<string[]>("migration-banner-hidden", []);
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [cleanup, setCleanup] = useState(false);
  const [cleanupError, setCleanupError] = useState<string | null>(null);
  const sampler = useRef<{ key: string; t: number; b: number } | null>(null);
  const prevState = useRef<string | undefined>(undefined);

  const state = mig?.state;
  const running = state === "running";

  // 进行中结束时通知父级，让账号数据与节点数据重新读取。
  useEffect(() => {
    if (prevState.current === "running" && state !== "running") onEnded();
    prevState.current = state;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  if (!mig) return null;
  const key = `${mig.id}:${mig.state}`;
  if (hidden.includes(key)) return null;
  if (!running) {
    const fin = parseTime(mig.finished_at ?? mig.updated_at ?? null);
    if (fin && Date.now() - fin.getTime() > TERMINAL_HIDE_MS) return null;
    if (mig.state === "succeeded" && user.home_node_id !== mig.target_node_id) return null;
  }

  const route = `${nodeNameOf(nodes, mig.source_node_id)} → ${nodeNameOf(nodes, mig.target_node_id)}`;
  const phase = phaseText(mig.phase);
  const done = mig.bytes_done ?? 0;
  const total = mig.bytes_total ?? 0;
  const pct = total > 0 ? Math.min(100, Math.floor((done / total) * 100)) : null;

  // 速率：本次打开后第一个样本起算，满两秒才算（spec-A 4.8）。阶段或总量变化时重新起算。
  const sampleKey = `${mig.phase}|${total}`;
  if (running && (!sampler.current || sampler.current.key !== sampleKey)) {
    sampler.current = { key: sampleKey, t: Date.now(), b: done };
  }
  const elapsed = sampler.current ? (Date.now() - sampler.current.t) / 1000 : 0;
  const rate = running && sampler.current && elapsed >= 2 ? (done - sampler.current.b) / elapsed : null;
  const eta = rate && rate > 0 && total > done ? formatEta((total - done) / rate) : null;

  const tone: "busy" | "ok" | "bad" | "off" =
    mig.state === "running" ? "busy" : mig.state === "succeeded" ? "ok" : mig.state === "failed" ? "bad" : "off";
  const text = (() => {
    if (running) {
      return `正在迁移 ${route} · ${phase}${pct != null ? ` · ${pct}%` : ""}${mig.cancel_requested ? " · 正在取消…" : ""}`;
    }
    if (mig.state === "succeeded") return `已迁移完成 ${route}，源节点数据待清理`;
    if (mig.state === "failed") return `迁移失败 ${route} · 停在「${phase}」`;
    if (mig.state === "cancelled") return `迁移已取消 ${route}`;
    return `迁移 ${route} · ${enumLabel(mig.state)}`;
  })();

  const isOpen = expanded ?? mig.state === "failed";
  const canCancel = running && CANCELLABLE_PHASES.includes(mig.phase) && !mig.cancel_requested;
  const canDiscard = mig.state === "failed" && !mig.flipped;
  const ended = !running;

  const hide = () => setHidden((h) => [key, ...h.filter((x) => x !== key)].slice(0, 50));

  const run = async (fn: () => Promise<unknown>, okText: string, after?: () => void) => {
    setBusy(true);
    try {
      await fn();
      notify({ text: okText });
      after?.();
      onReload();
    } catch (e) {
      notify({ tone: "error", text: friendlyError(e) });
    } finally {
      setBusy(false);
    }
  };

  const doCleanup = async () => {
    setCleanupError(null);
    setBusy(true);
    try {
      await cleanupMigratedSource(token, { migrationId: mig.id });
      setCleanup(false);
      hide();
      notify({ text: "源节点数据已清理" });
      onReload();
    } catch (e) {
      setCleanupError(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };

  const durationEnd = parseTime(mig.finished_at ?? null) ?? new Date();
  const started = parseTime(mig.created_at ?? null);
  const durationSec = started ? Math.max(0, Math.floor((durationEnd.getTime() - started.getTime()) / 1000)) : null;

  return (
    <section className={`mig mig-${mig.state}`} aria-label="迁移进度">
      <div className="mig-line">
        <StatusMark tone={tone}>{text}</StatusMark>
        <span className="mig-actions">
          {canCancel && (
            <button type="button" className="btn" disabled={busy} onClick={() => run(() => cancelOperatorMigration(token, mig.id), "已请求取消，目标节点上已传的部分会删掉")}>
              取消迁移
            </button>
          )}
          {canDiscard && (
            <button type="button" className="btn" disabled={busy} onClick={() => run(() => discardMigrationStaging(token, mig.id), "已清理目标节点上的暂存")}>
              放弃续传
            </button>
          )}
          {mig.state === "succeeded" && (
            <button type="button" className="btn btn-danger" disabled={busy} onClick={() => setCleanup(true)}>
              清理源节点数据
            </button>
          )}
          <button type="button" className="link" onClick={() => setExpanded(!isOpen)}>
            {mig.state === "failed" ? "失败原因" : isOpen ? "收起" : "详情"}
          </button>
          {ended && (
            <button type="button" className="link" onClick={hide}>
              关闭
            </button>
          )}
        </span>
      </div>
      {running && total > 0 && (
        <>
          <div className="mig-bar" aria-hidden>
            <i style={{ width: `${pct ?? 0}%` }} />
          </div>
          <div className="mig-sub muted">
            已传 {fmtBytes(done)} / {fmtBytes(total)}
            {rate != null && ` · ${fmtBytes(Math.max(0, rate))}/s`}
            {eta && ` · 约剩 ${eta}`}
          </div>
        </>
      )}
      {isOpen && (
        <dl className="mig-detail">
          <dt>文件数</dt>
          <dd>{mig.files_total ?? "—"}</dd>
          <dt>开始</dt>
          <dd>{started ? fmtDateTime(started) : "—"}</dd>
          <dt>结束</dt>
          <dd>{running ? "进行中" : mig.finished_at ? fmtDateTime(mig.finished_at) : "—"}</dd>
          <dt>用时</dt>
          <dd>{durationSec != null ? formatEta(durationSec) : "—"}</dd>
          {mig.error && (
            <>
              <dt>失败原因</dt>
              <dd className="tone-bad">{mig.error}</dd>
            </>
          )}
          {mig.state === "failed" && !mig.flipped && (
            <>
              <dt>说明</dt>
              <dd className="muted">
                已传到目标节点的部分保留着，再次「迁移到其它节点…」选同一个目标会接着传；不打算再迁就放弃续传，释放目标节点磁盘。
              </dd>
            </>
          )}
          <dt>完成时间</dt>
          <dd>{mig.finished_at ? <RelTime value={mig.finished_at} /> : "—"}</dd>
        </dl>
      )}
      {cleanup && (
        <ImpactSheet
          open
          title="清理源节点数据"
          onClose={() => setCleanup(false)}
          busy={busy}
          who={user.username}
          what={`${nodeNameOf(nodes, mig.source_node_id)} 上迁移前留下的账号数据`}
          undo="不能撤回"
          now={busy ? "处理中" : "未开始"}
          error={cleanupError}
          primary={{ label: "确认清理", onClick: () => void doCleanup(), danger: true }}
        >
          <p>清理后源节点上的这份数据无法恢复。确认新节点上的账号工作正常后再清理。</p>
        </ImpactSheet>
      )}
    </section>
  );
}

function formatEta(sec: number): string {
  const s = Math.round(sec);
  if (s < 60) return `${s} 秒`;
  if (s < 3600) return `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
  return `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`;
}

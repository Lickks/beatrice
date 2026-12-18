import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useAdminEvents } from "../../adminEvents";
import {
  getMigrationBatch, listMigrationBatches, previewMigrationBatchItem, startMigrationBatch,
  type ControlPlaneNode, type MigrationBatch, type MigrationBatchPreview, type MigrationBatchSummary,
} from "../../api";
import { accountName } from "../../components/AccountLabel";
import Modal from "../../components/Modal";
import NodeSelect from "../../components/NodeSelect";
import { message, operatorPath, type OperatorRow } from "../operatorShared";
import { bytes, fmtTime } from "./data";
import { blockerText, MIGRATE_NOTICE, MIGRATION_PHASES, MigrationProgress, migrationErrorText, nodeLabelOf } from "./migrationParts";

const PREVIEW_CONCURRENCY = 2;
const BATCH_REASONS: Record<string, string> = {
  user_missing: "账号已删除",
  source_node_required: "未分配节点",
  migration_running: "已有迁移在进行",
  rollback_pending: "目标节点清理待确认，请到账号详情重试清理",
  source_changed: "账号归属已变化，请重新预检",
  batch_disk_insufficient: "按当前顺序，目标盘剩余空间不足",
  batch_inodes_insufficient: "按当前顺序，目标盘可创建的文件和目录数量不足",
};
const reasonText = (code: string) => BATCH_REASONS[code] || migrationErrorText(blockerText(code));

type Preview = { plan: MigrationBatchPreview } | { error: string };
type Props = { token: string; nodes: ControlPlaneNode[]; onClose: () => void };

function canRetryPreview(result: Preview | undefined): boolean {
  return !result || "error" in result || result.plan.blockers.some((reason) =>
    reason === "migration_estimate_unavailable" || reason === "migration_capacity_unavailable");
}

function budgetBatch(accounts: OperatorRow[], results: Record<string, Preview>) {
  const plans = accounts.flatMap((account) => {
    const result = results[account.id];
    return result && "plan" in result ? [result.plan] : [];
  });
  // 每项读的是同一目标盘，取预检期间最低的读数，执行时服务端再读实际余量。
  let freeBytes = Math.min(...plans.map((plan) => plan.available_bytes ?? Infinity));
  let freeEntries = Math.min(...plans.map((plan) => plan.available_entries ?? Infinity));
  let ready = 0;
  let allocated = 0;
  let entries = 0;
  const blocked = new Map<string, string[]>();
  for (const plan of plans) {
    const blockers = [...plan.blockers];
    const size = plan.allocated_bytes ?? 0;
    const count = plan.entries ?? 0;
    if (!blockers.length && !plan.warnings.includes("migration_staging_recheck")) {
      if (size > freeBytes) blockers.push("batch_disk_insufficient");
      if (count > freeEntries) blockers.push("batch_inodes_insufficient");
    }
    blocked.set(plan.user_id, blockers);
    if (!blockers.length) {
      ready += 1;
      allocated += size;
      entries += count;
      freeBytes -= size;
      freeEntries -= count;
    }
  }
  return { ready, allocated, entries, blocked };
}

export function MigrationBatchConfirm({ token, nodes, onClose, accounts, onStarted }: Props & {
  accounts: OperatorRow[];
  onStarted: (batch: MigrationBatch) => void;
}) {
  const [target, setTarget] = useState("");
  const [retry, setRetry] = useState(0);
  const [results, setResults] = useState<Record<string, Preview>>({});
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const inFlight = useRef(false);
  const requestId = useRef("");
  const previewEpoch = useRef(0);
  const retryIds = useRef<Set<string> | null>(null);

  useEffect(() => {
    if (!target) return;
    const epoch = ++previewEpoch.current;
    const pending = retryIds.current ? accounts.filter((account) => retryIds.current?.has(account.id)) : accounts;
    let next = 0;
    const preview = async () => {
      while (epoch === previewEpoch.current && next < pending.length) {
        const account = pending[next++];
        let result: Preview;
        try {
          result = { plan: await previewMigrationBatchItem(token, account.id, target) };
        } catch (error) {
          result = { error: message(error) };
        }
        if (epoch === previewEpoch.current) setResults((current) => ({ ...current, [account.id]: result }));
      }
    };
    for (let worker = 0; worker < Math.min(PREVIEW_CONCURRENCY, pending.length); worker++) void preview();
    return () => { ++previewEpoch.current; };
  }, [accounts, target, token, retry]);

  const { ready, allocated, entries, blocked } = budgetBatch(accounts, results);
  const hasErrors = Object.values(results).some((result) => "error" in result);
  const canRecheck = Object.values(results).some(canRetryPreview);
  const checked = Object.keys(results).length === accounts.length;
  const allowed = target && checked && !hasErrors && ready > 0 && !submitting;

  const start = async () => {
    if (!allowed || inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setSubmitError("");
    if (!requestId.current) {
      requestId.current = Array.from(crypto.getRandomValues(new Uint8Array(16)),
        (byte) => byte.toString(16).padStart(2, "0")).join("");
    }
    try {
      const items = accounts.flatMap((account) => {
        const result = results[account.id];
        if (!result || !("plan" in result)) return [];
        const { user_id, source_node_id, source_revision } = result.plan;
        return [{ user_id, source_node_id, source_revision, skip_reason: blocked.get(user_id)?.[0] ?? null }];
      });
      onStarted((await startMigrationBatch(token, target, requestId.current, items)).batch);
    } catch (error) {
      setSubmitError(message(error));
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  };

  return (
    <Modal open wide className="acc-batch-dialog" title="批量迁移" onClose={submitting ? () => undefined : onClose} footer={
      <>
        <button type="button" className="secondary" disabled={submitting} onClick={onClose}>取消</button>
        <button type="button" className="acc-batch-action-wide" disabled={!allowed} onClick={() => void start()}>
          {submitting ? "处理中…" : `开始迁移 ${ready} 个账号`}
        </button>
      </>
    }>
      <NodeSelect label="目标节点" nodes={nodes} value={target} disabled={submitting} required onChange={(nodeId) => {
        ++previewEpoch.current;
        retryIds.current = null;
        setResults({});
        setSubmitError("");
        requestId.current = "";
        setTarget(nodeId);
      }} />
      <p className="resource-warning">{MIGRATE_NOTICE}</p>
      <p className="muted">最多同时预拷贝两个账号，按顺序逐个切换。关闭页面后仍会继续，每个账号迁移时会重新检查容量。</p>
      {checked && ready > 0 && (
        <p>预计迁移 {ready} 个账号 · 占用约 {bytes(allocated)} · {entries.toLocaleString("zh-CN")} 个文件和目录</p>
      )}
      <div className="ltable acc-batch-table" tabIndex={0}>
        <table role="table">
          <thead role="rowgroup"><tr role="row"><th role="columnheader">账号</th><th role="columnheader">归属节点</th><th role="columnheader">预检结果</th></tr></thead>
          <tbody role="rowgroup">{accounts.map((account) => {
            const result = results[account.id];
            const plan = result && "plan" in result ? result.plan : undefined;
            const source = plan ? plan.source_node_id : account.home_node_id;
            const blockers = plan ? blocked.get(plan.user_id) ?? [] : [];
            return (
              <tr role="row" key={account.id}>
                <td role="cell">{accountName(account)}</td>
                <td role="cell">{source ? nodeLabelOf(nodes, source) : "未分配"}</td>
                <td role="cell">{result && "error" in result ? <span className="err">{result.error}</span>
                  : !plan ? (target ? "正在预检…" : "—")
                  : blockers.length ? <span className="muted">{canRetryPreview(result) ? "待重新预检" : "跳过"} · {blockers.map(reasonText).join("；")}</span>
                  : <>可迁移{plan.user_bytes != null && ` · 约 ${bytes(plan.user_bytes)}`}{plan.warnings.length > 0 && <div className="muted">{plan.warnings.map(reasonText).join("；")}</div>}</>}
                </td>
              </tr>
            );
          })}</tbody>
        </table>
      </div>
      {canRecheck && <button type="button" className="secondary sm" disabled={submitting} onClick={() => {
        ++previewEpoch.current;
        const pending = new Set(accounts.filter((account) => canRetryPreview(results[account.id])).map((account) => account.id));
        retryIds.current = pending;
        setResults((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !pending.has(id))));
        setSubmitError("");
        requestId.current = "";
        setRetry((attempt) => attempt + 1);
      }}>重新预检</button>}
      {submitError && <p className="err" role="alert">{submitError}</p>}
    </Modal>
  );
}

const BATCH_STATES: Record<MigrationBatch["items"][number]["state"], string> = {
  queued: "排队中", running: "迁移中", succeeded: "已完成",
  failed: "失败", cancelled: "已取消", skipped: "跳过", not_run: "未执行",
};

const BATCH_STATUS: Record<MigrationBatchSummary["state"], string> = {
  running: "进行中", finished: "已结束", start_failed: "启动失败",
};

export function MigrationBatchProgress({ token, nodes, onClose, initial }: Props & {
  initial: MigrationBatch | null;
}) {
  const [selected, setSelected] = useState(initial?.id ?? "");
  const [batch, setBatch] = useState<MigrationBatch | null>(initial);
  const [batches, setBatches] = useState<MigrationBatchSummary[] | null>(null);
  const [error, setError] = useState("");
  const sequence = useRef(0);

  const load = useCallback(async () => {
    const version = ++sequence.current;
    try {
      if (selected) {
        const result = await getMigrationBatch(token, selected);
        if (version === sequence.current) setBatch(result.batch);
      } else {
        const result = await listMigrationBatches(token);
        if (version === sequence.current) setBatches(result.batches);
      }
      if (version === sequence.current) setError("");
    } catch (cause) {
      if (version === sequence.current) setError(message(cause));
    }
  }, [selected, token]);

  useEffect(() => {
    void load();
    return () => { ++sequence.current; };
  }, [load]);
  useAdminEvents(token, (topic, id) =>
    topic === "migration-batches" && (!selected || selected === id) ||
    topic === "migration" && batch?.state === "running" && batch.items.some((item) => item.user_id === id),
    () => void load()
  );

  const current = batch?.id === selected ? batch : null;
  const counts = current ? Object.entries(BATCH_STATES).map(([state, label]) => {
    const count = current.items.filter((item) => item.state === state).length;
    return count ? `${label} ${count}` : "";
  }).filter(Boolean).join(" · ") : "";
  return (
    <Modal open wide className="acc-batch-dialog" title="批量迁移进度" onClose={onClose} footer={
      <>
        {selected && <button type="button" className="secondary acc-batch-action-wide" onClick={() => { setSelected(""); setError(""); }}>返回批次列表</button>}
        <button type="button" className="secondary" onClick={() => void load()}>刷新</button>
        <button type="button" className="secondary" onClick={onClose}>关闭</button>
      </>
    }>
      {error && <p className="err" role="alert">{error}</p>}
      {selected ? (
        current ? <>
          <p>目标节点 <b>{nodeLabelOf(nodes, current.target_node_id)}</b></p>
          <p className="muted">{counts}</p>
          <div className="ltable acc-batch-table" tabIndex={0}>
            <table role="table">
              <thead role="rowgroup"><tr role="row"><th role="columnheader">账号</th><th role="columnheader">来源节点</th><th role="columnheader">迁移状态</th></tr></thead>
              <tbody role="rowgroup">{current.items.map((item) => {
                const job = item.migration;
                const reason = job?.error || item.reason;
                return <tr role="row" key={item.user_id}>
                  <td role="cell"><Link to={operatorPath(item.user_id)} onClick={onClose}>{item.username}</Link></td>
                  <td role="cell">{item.source_node_id ? nodeLabelOf(nodes, item.source_node_id) : "未分配"}</td>
                  <td role="cell">
                    {job?.phase === "projection_pending" ? "已完成，请确认目标节点可用" : BATCH_STATES[item.state]}
                    {job?.phase === "rollback_pending" && <div className="muted">目标节点清理待确认，请到账号详情重试清理。</div>}
                    {job?.phase === "rollback_failed" && (
                      <div className="err">{MIGRATION_PHASES.rollback_failed}。当前归属 {job.current_node_id ? nodeLabelOf(nodes, job.current_node_id) : "未分配"}。</div>
                    )}
                    {job && item.state === "failed" && job.phase !== "rollback_pending" && job.phase !== "rollback_failed" && (
                      <> · {MIGRATION_PHASES[job.phase] || job.phase}</>
                    )}
                    {job && item.state === "running" && <> · {MIGRATION_PHASES[job.phase] || job.phase}<MigrationProgress migration={job} /></>}
                    {reason && <div className="muted">{reasonText(reason)}</div>}
                  </td>
                </tr>;
              })}</tbody>
            </table>
          </div>
        </> : !error && <p className="muted">读取中…</p>
      ) : batches?.length ? (
        <div className="ltable acc-batch-table acc-batch-table--history" tabIndex={0}>
          <table role="table">
            <thead role="rowgroup"><tr role="row"><th role="columnheader">提交时间</th><th role="columnheader">目标节点</th><th role="columnheader">账号</th><th role="columnheader">状态</th><th role="columnheader">操作</th></tr></thead>
            <tbody role="rowgroup">{batches.map((entry) => <tr role="row" key={entry.id} data-batch-id={entry.id}>
              <td role="cell">{fmtTime(entry.created_at)}</td><td role="cell">{nodeLabelOf(nodes, entry.target_node_id)}</td><td role="cell">{entry.count}</td>
              <td role="cell">{BATCH_STATUS[entry.state]}</td>
              <td role="cell"><button type="button" className="secondary sm" onClick={() => { setError(""); setSelected(entry.id); }}>查看进度</button></td>
            </tr>)}</tbody>
          </table>
        </div>
      ) : !error && <p className="muted">{batches ? "暂无批量迁移记录" : "读取中…"}</p>}
    </Modal>
  );
}

import { useState } from "react";
import {
  assignOperatorNode,
  cancelOperatorMigration,
  cleanupMigratedSource,
  discardMigrationStaging,
  planOperatorMigration,
  startOperatorMigration,
  type MigrationPlan,
} from "../../api";
import NodeSelect, { nodeStatus } from "../../components/NodeSelect";
import { StatusDot, toast, type Tone } from "../../components/ui";
import { message } from "../operatorShared";
import Block, { KV } from "./Block";
import { dotTone, fmtTime, migrationElapsed } from "./data";
import { MIGRATION_CANCELLABLE, MIGRATION_PHASES, MIGRATION_STATE, MigrationProgress, nodeLabelOf, PlanSummary } from "./migrationParts";
import type { DetailCtx } from "./types";

export default function MigrationTab({ ctx }: { ctx: DetailCtx }) {
  const { operator, nodes, token, migration } = ctx;
  const [target, setTarget] = useState("");
  const [plan, setPlan] = useState<MigrationPlan | null>(null);
  const [busy, setBusy] = useState(false);
  const [assignOpen, setAssignOpen] = useState(false);
  const [assignTarget, setAssignTarget] = useState("");

  const home = nodes.find((node) => node.id === operator.home_node_id);
  const homeState = home ? nodeStatus(home) : null;
  const sameNode = !target || target === operator.home_node_id;
  const blocked = plan !== null && plan.blockers.length > 0;
  const [label, tone]: [string, Tone] = migration
    ? (MIGRATION_STATE[migration.state] ?? [migration.cancel_requested ? "正在取消…" : "进行中", "warn"])
    : ["", "off"];

  const doPlan = async () => {
    setBusy(true);
    ctx.setError("");
    try {
      setPlan(await planOperatorMigration(token, operator.id, target));
    } catch (e) {
      ctx.setError(message(e));
      setPlan(null);
    } finally {
      setBusy(false);
    }
  };
  const doStart = async () => {
    setBusy(true);
    ctx.setError("");
    try {
      const result = await startOperatorMigration(token, operator.id, target);
      ctx.setMigration(result.migration);
      setPlan(result.plan);
      toast("迁移已启动");
    } catch (e) {
      ctx.setError(message(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="acc-pane">
      <Block title="迁移到其它节点">
        <p className="resource-warning">
          先在后台预拷贝，这段时间用户照常可用；最后切换时账号会断开一两分钟，正在跑的任务会被停掉，请先通知用户。迁完客户端自动连到新节点。源节点数据会保留，确认无误后再清理。
        </p>
        <KV label="当前归属">
          {operator.home_node_id
            ? <StatusDot tone={dotTone(homeState?.tone || "neutral")}>{operator.home_node_name || home?.name || operator.home_node_id} · {homeState?.label || "状态未知"}</StatusDot>
            : <StatusDot tone="bad">未分配</StatusDot>}
        </KV>
        <div className="node-assignment-form">
          <NodeSelect nodes={nodes} value={target} onChange={(id) => { setTarget(id); setPlan(null); }} required disabled={busy} />
          <button type="button" className="secondary" disabled={busy || sameNode} onClick={() => void doPlan()}>预检</button>
          <button type="button" disabled={busy || sameNode || blocked || migration?.state === "running"} onClick={() => void doStart()}>迁移到该节点</button>
        </div>
        {plan && <PlanSummary plan={plan} operator={operator} />}
      </Block>

      {migration && (
        <Block title="迁移进度">
          <KV label="状态"><StatusDot tone={tone}>{label}</StatusDot></KV>
          <KV label="阶段">{MIGRATION_PHASES[migration.phase] || migration.phase}</KV>
          <KV label="源 → 目标">{nodeLabelOf(nodes, migration.source_node_id)} → {nodeLabelOf(nodes, migration.target_node_id)}</KV>
          <KV label="文件数">{migration.files_total != null ? migration.files_total.toLocaleString("zh-CN") : "-"}</KV>
          <KV label="开始">{fmtTime(migration.created_at)}</KV>
          <KV label="结束">{migration.finished_at ? fmtTime(migration.finished_at) : migration.state === "running" ? "进行中" : "-"}</KV>
          <KV label="用时">{migrationElapsed(migration.created_at, migration.finished_at)}</KV>
          <MigrationProgress migration={migration} />
          {migration.error && <p className="err">失败原因：{migration.error}</p>}
          {migration.state === "failed" && !migration.flipped && (
            <p className="muted">已传到目标节点的部分保留着，再点「迁移到该节点」会接着传；不打算再迁就放弃续传，释放目标节点磁盘。</p>
          )}
          <div className="row mt-8">
            {migration.state === "running" && MIGRATION_CANCELLABLE.has(migration.phase) && !migration.cancel_requested && (
              <button type="button" className="secondary" disabled={busy || ctx.busy} onClick={() => void ctx.run(async () => { ctx.setMigration((await cancelOperatorMigration(token, migration.id)).migration); }, "已请求取消，目标节点上已传的部分会删掉", { reload: "control" })}>取消迁移</button>
            )}
            {migration.state === "failed" && !migration.flipped && (
              <button type="button" className="secondary" disabled={busy || ctx.busy} onClick={() => void ctx.run(async () => { await discardMigrationStaging(token, migration.id); }, "已清理目标节点上的暂存", { reload: "control" })}>放弃续传</button>
            )}
            {migration.state === "succeeded" && (
              <button type="button" className="danger" disabled={busy || ctx.busy} onClick={() => void ctx.run(async () => { await cleanupMigratedSource(token, { migrationId: migration.id }); }, "源节点数据已清理", { reload: "control" })}>清理源节点数据</button>
            )}
          </div>
        </Block>
      )}

      <Block title="仅改归属（不搬数据）">
        <p className="muted">不搬任何数据，用户在目标节点得到一个空环境。</p>
        {!assignOpen ? (
          <button type="button" className="secondary" disabled={ctx.busy} onClick={() => setAssignOpen(true)}>展开仅改归属</button>
        ) : (
          <div className="node-assignment-form">
            <NodeSelect nodes={nodes} value={assignTarget} onChange={setAssignTarget} required disabled={ctx.busy} />
            <button
              type="button"
              className="danger"
              disabled={ctx.busy || !assignTarget || assignTarget === operator.home_node_id}
              onClick={() => void ctx.run(() => assignOperatorNode(token, operator.id, assignTarget), "归属节点已更新；原节点数据未迁移。", { reload: "both" })}
            >仅改归属，不搬数据</button>
          </div>
        )}
      </Block>
    </div>
  );
}

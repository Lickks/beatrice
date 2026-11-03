// 引擎与升级（spec-A 第 8 节，/upgrades）。
// 唯一主角：每台节点两个引擎的版本与更新进度（节点 × 引擎矩阵）。唯一主动作：勾选后下发更新或回滚，经影响单确认。
import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import {
  checkEngineUpdates,
  getEngineNodeVersions,
  getEngineUpdateStatus,
  getNodeUpgradeOverview,
  listNodes,
  rollbackEngineUpdates,
  startEngineUpdates,
  type ControlPlaneNode,
  type EngineKey,
  type EngineUpdateEntry,
  type EngineUpdateState,
  type NodeImage,
  type NodeUpgradeJob,
  type NodeUpgradeOverview,
} from "../../api";
import { useAuth } from "../../auth";
import { friendlyError } from "../../errors";
import { parseTime } from "../../format";
import { ErrorBar, ImpactBatch, ImpactSheet, MoreMenu, PageHeader, ReadingLine, StatusMark, Tabs, usePolling, useToast, type Tone } from "../../ui";
import { isEngine, useLoad } from "../models/shared";
import { NodeImages, jobActive } from "./NodeImages";
import { UpgradeWizard } from "./UpgradeWizard";
import {
  errorText,
  fmtElapsed,
  isEntryActive,
  isEntryFailed,
  nodeStatusMark,
  stageText,
} from "./upgradeUtil";
import "../models/pages.css";
import "./upgrades.css";

const ENGINES: EngineKey[] = ["claude", "codex"];
const ENGINE_NAME: Record<EngineKey, string> = { claude: "Claude Code", codex: "Codex" };
const cellKey = (nodeId: string, e: EngineKey) => `${nodeId}|${e}`;

function allEntries(st: EngineUpdateState | undefined): EngineUpdateEntry[] {
  return Object.values(st?.nodes ?? {}).flatMap((byEngine) => Object.values(byEngine ?? {}));
}

function engineStateActive(st: EngineUpdateState | undefined): boolean {
  return allEntries(st).some(isEntryActive);
}

function sortByUploaded(images: NodeImage[]): NodeImage[] {
  return [...images].sort((a, b) => (parseTime(b.uploaded_at)?.getTime() ?? 0) - (parseTime(a.uploaded_at)?.getTime() ?? 0));
}

type Pending = {
  kind: "update" | "rollback";
  cells: Array<{ nodeId: string; engine: EngineKey }>;
  /** 整引擎回滚（全部节点）：不带节点 ID。 */
  wholeEngine?: EngineKey;
};

type Wizard = { step: 1 | 2; version: string | null; nodeIds: string[] };

export function UpgradesPage() {
  const { token } = useAuth();
  const tk = token ?? "";
  const notify = useToast();
  const [sp, setSp] = useSearchParams();

  const action = sp.get("action");
  const tab: "engines" | "images" = sp.get("tab") === "images" || action === "image" ? "images" : "engines";

  const nodes = useLoad(() => listNodes(tk), [tk]);
  const nodeVersions = useLoad(() => getEngineNodeVersions(tk), [tk]);
  const status = usePolling(() => getEngineUpdateStatus(tk), (d) => (engineStateActive(d) ? 5000 : 60000), [tk]);
  const overview = usePolling<NodeUpgradeOverview>(
    () => getNodeUpgradeOverview(tk),
    (d) => ((d?.jobs ?? []).some(jobActive) ? 5000 : 60000),
    [tk],
  );

  const [checked, setChecked] = useState<Record<string, string> | null>(null);
  const [checking, setChecking] = useState(false);
  const [pageErr, setPageErr] = useState<string | null>(null);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [pending, setPending] = useState<Pending | null>(null);
  const [sheetBusy, setSheetBusy] = useState(false);
  const [wizard, setWizard] = useState<Wizard | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const wasActive = useRef(false);
  const preselected = useRef(false);

  const nodeList: ControlPlaneNode[] = nodes.data ?? [];
  const images = useMemo(() => sortByUploaded(overview.data?.images ?? []), [overview.data]);
  const anyActive = engineStateActive(status.data);
  const jobs = overview.data?.jobs ?? [];
  const anyJobActive = jobs.some(jobActive);

  const latest = (e: EngineKey): string | undefined => checked?.[e] ?? status.data?.targets?.[e] ?? undefined;
  const entryOf = (nodeId: string, e: EngineKey): EngineUpdateEntry | undefined => status.data?.nodes?.[nodeId]?.[e];
  const installedOf = (nodeId: string, e: EngineKey): string | null => nodeVersions.data?.nodes?.[nodeId]?.[e] ?? null;

  // 每个格子的视图：实装版本、状态文字、类别。
  type CellView = {
    installed: string | null;
    target: string | undefined;
    entry: EngineUpdateEntry | undefined;
    outdated: boolean;
    latestOk: boolean;
    kind: "busy" | "failed" | "offline" | "done" | "unknown" | "outdated" | "latest" | "none";
    text: string;
    reason: string | null;
  };
  const viewOf = (nodeId: string, e: EngineKey): CellView => {
    const installed = installedOf(nodeId, e);
    const target = latest(e);
    const entry = entryOf(nodeId, e);
    const outdated = !!installed && !!target && installed !== target;
    const latestOk = !!installed && !!target && installed === target;
    const base = { installed, target, entry, outdated, latestOk };
    if (entry && isEntryActive(entry)) {
      const elapsed =
        entry.updated_at != null && entry.started_at != null ? fmtElapsed(entry.updated_at - entry.started_at) : null;
      const pct =
        entry.downloaded_bytes != null && entry.total_bytes
          ? Math.min(100, Math.round((entry.downloaded_bytes / entry.total_bytes) * 100))
          : null;
      return {
        ...base,
        kind: "busy",
        text: `${stageText(entry.stage, entry.state)} → ${entry.target_version ?? target ?? ""}${pct != null ? ` · ${pct}%` : ""}${elapsed ? ` · 已用 ${elapsed}` : ""}`,
        reason: null,
      };
    }
    if (isEntryFailed(entry)) {
      return {
        ...base,
        kind: "failed",
        text: `更新失败 → ${entry?.target_version ?? target ?? ""}`,
        reason: errorText(entry?.error),
      };
    }
    if (entry?.state === "offline") return { ...base, kind: "offline", text: "离线，等待上线", reason: null };
    if (entry?.state === "applied") return { ...base, kind: "done", text: "已接管", reason: null };
    if (entry?.state === "rolled_back") return { ...base, kind: "done", text: "已回滚", reason: null };
    if (installed == null) return { ...base, kind: "unknown", text: "版本未知", reason: null };
    if (outdated) return { ...base, kind: "outdated", text: `可更新到 ${target}`, reason: null };
    if (latestOk) return { ...base, kind: "latest", text: "已是最新", reason: null };
    return { ...base, kind: "none", text: "", reason: null };
  };

  // 所有格子（用于计数与全部更新的可用性）
  const allCells = nodeList.flatMap((n) => ENGINES.map((e) => ({ nodeId: n.id, engine: e, v: viewOf(n.id, e) })));
  const outdatedCells = allCells.filter((c) => c.v.outdated);
  const allLatest = allCells.length > 0 && allCells.every((c) => c.v.latestOk);
  const failedCount = allEntries(status.data).filter(isEntryFailed).length;
  const totalEntries = allEntries(status.data).length;

  // 预选：?node= 与 ?engine=，只在首次拿到节点时生效。
  useEffect(() => {
    if (preselected.current || !nodes.data) return;
    preselected.current = true;
    const n = sp.get("node");
    const e = sp.get("engine");
    if (!n) return;
    const engs = isEngine(e) ? [e] : ENGINES;
    setSel(new Set(engs.map((x) => cellKey(n, x))));
  }, [nodes.data, sp]);

  // 进行中 → 结束：提示结果，并刷新节点实测版本。
  useEffect(() => {
    if (!status.data) return;
    if (wasActive.current && !anyActive) {
      const entries = allEntries(status.data);
      const failed = entries.filter(isEntryFailed).length;
      const ok = entries.filter((x) => !isEntryFailed(x) && (x.state === "applied" || x.state === "rolled_back")).length;
      nodeVersions.reload();
      notify(
        failed
          ? { text: `引擎更新结束：${ok} 项成功，${failed} 项失败（失败原因见各单元格的说明）`, tone: "error" }
          : { text: `引擎更新完成：${ok} 项成功` },
      );
    }
    wasActive.current = anyActive;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status.data]);

  const check = async () => {
    setChecking(true);
    setPageErr(null);
    try {
      const r = await checkEngineUpdates(tk);
      setChecked(r.versions ?? {});
      nodeVersions.reload();
    } catch (err) {
      setPageErr(`检查更新失败：admin_engine_update_check · ${friendlyError(err)}`);
    } finally {
      setChecking(false);
    }
  };

  const refreshAll = () => {
    nodes.reload();
    nodeVersions.reload();
    status.reload();
    overview.reload();
    void check();
  };

  const switchTab = (next: "engines" | "images") => {
    const copy = new URLSearchParams(sp);
    copy.set("tab", next);
    copy.delete("action");
    setSp(copy, { replace: true });
  };

  // 从 ?action=image 进入：直接打开升级向导，并切到镜像分区。
  const openedFromUrl = useRef(false);
  useEffect(() => {
    if (openedFromUrl.current || action !== "image") return;
    openedFromUrl.current = true;
    setWizard({ step: 1, version: null, nodeIds: [] });
    const copy = new URLSearchParams(sp);
    copy.set("tab", "images");
    copy.delete("action");
    setSp(copy, { replace: true });
  }, [action, sp, setSp]);

  const openWizard = (opts: { version?: string; nodeIds?: string[] }) => {
    const nodeIds = opts.nodeIds ?? [];
    setWizard({ step: opts.version || nodeIds.length ? 2 : 1, version: opts.version ?? null, nodeIds });
  };

  /** 下发：按引擎分组，每个引擎一次。 */
  const runPending = async () => {
    if (!pending || sheetBusy) return;
    setSheetBusy(true);
    setPageErr(null);
    try {
      if (pending.kind === "update") {
        const byEngine = new Map<EngineKey, string[]>();
        for (const c of pending.cells) byEngine.set(c.engine, [...(byEngine.get(c.engine) ?? []), c.nodeId]);
        for (const [engine, nodeIds] of byEngine) {
          await startEngineUpdates(tk, { engines: [engine], nodeIds });
        }
        notify({ text: "已下发引擎更新" });
      } else {
        const e = pending.wholeEngine ?? pending.cells[0].engine;
        if (pending.wholeEngine) await rollbackEngineUpdates(tk, e);
        else await rollbackEngineUpdates(tk, e, pending.cells[0].nodeId);
        notify({ text: "已下发回滚" });
      }
      setSel(new Set());
      setPending(null);
      status.reload();
    } catch (err) {
      setPending(null);
      setPageErr(
        pending.kind === "update"
          ? `下发失败：admin_engine_update_start · ${friendlyError(err)}`
          : `回滚失败：admin_engine_update_rollback · ${friendlyError(err)}`,
      );
    } finally {
      setSheetBusy(false);
    }
  };

  // 整引擎回滚：影响范围是该引擎有更新状态的全部节点。
  const pendingCells: Array<{ nodeId: string; engine: EngineKey }> = !pending
    ? []
    : pending.wholeEngine
      ? nodeList.filter((n) => !!entryOf(n.id, pending.wholeEngine!)).map((n) => ({ nodeId: n.id, engine: pending.wholeEngine! }))
      : pending.cells;
  const pendingNodes = nodeList.filter((n) => pendingCells.some((c) => c.nodeId === n.id));
  const pendingEngines = [...new Set(pendingCells.map((c) => c.engine))];
  const pendingSheetTitle = !pending
    ? ""
    : pending.kind === "update"
      ? `更新 ${pendingCells.length} 项引擎`
      : pending.wholeEngine
        ? `回滚 ${ENGINE_NAME[pending.wholeEngine]} 全部节点`
        : `回滚 ${ENGINE_NAME[pending.cells[0]?.engine ?? "claude"]}`;

  const toggleCell = (nodeId: string, e: EngineKey) =>
    setSel((cur) => {
      const next = new Set(cur);
      const k = cellKey(nodeId, e);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });

  const toggleRow = (nodeId: string) =>
    setSel((cur) => {
      const next = new Set(cur);
      const keys = ENGINES.map((e) => cellKey(nodeId, e));
      const all = keys.every((k) => next.has(k));
      keys.forEach((k) => (all ? next.delete(k) : next.add(k)));
      return next;
    });

  const toggleEngineAll = (e: EngineKey) =>
    setSel((cur) => {
      const next = new Set(cur);
      const keys = nodeList.map((n) => cellKey(n.id, e));
      const all = keys.every((k) => next.has(k));
      keys.forEach((k) => (all ? next.delete(k) : next.add(k)));
      return next;
    });

  const selectedCells = allCells.filter((c) => sel.has(cellKey(c.nodeId, c.engine))).map((c) => ({ nodeId: c.nodeId, engine: c.engine }));
  const dispatchLock = anyActive ? "有更新正在进行，结束后才能再发起" : undefined;
  const hasState = (e: EngineKey) => allEntries(status.data).length > 0 && Object.values(status.data?.nodes ?? {}).some((b) => !!b?.[e]);

  const sheetWho = pending ? <ImpactBatch noun="节点" names={pendingNodes.map((n) => n.name)} /> : null;
  const sheetWhat = pending
    ? pendingEngines.map((e) => ENGINE_NAME[e]).join("、")
    : null;

  const renderCell = (n: ControlPlaneNode, e: EngineKey) => {
    const v = viewOf(n.id, e);
    const retryMin = v.entry?.retry_at != null ? Math.ceil((v.entry.retry_at * 1000 - Date.now()) / 60_000) : null;
    const tone: Tone | null =
      v.kind === "busy" ? "busy" : v.kind === "failed" ? "bad" : v.kind === "offline" || v.kind === "unknown" ? "off" : v.kind === "outdated" ? "warn" : v.kind === "latest" || v.kind === "done" ? "ok" : null;
    return (
      <td key={e} className="pu-cell" title={v.entry?.error ?? undefined}>
        <div className="pu-cell-line">
          <input
            type="checkbox"
            aria-label={`选择 ${n.name} 的 ${ENGINE_NAME[e]}`}
            checked={sel.has(cellKey(n.id, e))}
            onChange={() => toggleCell(n.id, e)}
          />
          <span className="mono">{v.installed ?? "—"}</span>
          {v.text && (tone ? <StatusMark tone={tone}>{v.text}</StatusMark> : <span className="pu-muted">{v.text}</span>)}
          <span className="pu-cell-actions">
            {v.outdated && v.kind !== "busy" && (
              <button type="button" className="btn pu-mini" disabled={anyActive} title={dispatchLock} onClick={() => setPending({ kind: "update", cells: [{ nodeId: n.id, engine: e }] })}>
                更新
              </button>
            )}
            {v.kind === "failed" && (
              <button type="button" className="btn pu-mini" disabled={anyActive} title={dispatchLock} onClick={() => setPending({ kind: "update", cells: [{ nodeId: n.id, engine: e }] })}>
                重试
              </button>
            )}
            {v.entry && !isEntryActive(v.entry) && (
              <button type="button" className="btn pu-mini" disabled={anyActive} title={dispatchLock} onClick={() => setPending({ kind: "rollback", cells: [{ nodeId: n.id, engine: e }] })}>
                回滚
              </button>
            )}
          </span>
        </div>
        {v.reason && <div className="pf-reason">{v.reason}</div>}
        {retryMin != null && retryMin > 0 && <div className="pf-reason">节点约 {retryMin} 分钟后自动重试</div>}
      </td>
    );
  };

  const readErr = (what: string, err: unknown) => new Error(`${what} · ${friendlyError(err)}`);

  return (
    <div className="upgrades-page">
      <PageHeader
        title="引擎与升级"
        readout={
          tab === "images" ? (
            <ReadingLine
              items={[
                { key: "images", label: "镜像", value: images.length },
                { key: "jobs", label: "进行中任务", value: jobs.filter(jobActive).length },
              ]}
            />
          ) : (
            <ReadingLine
              items={[
                { key: "nodes", label: "节点", value: nodeList.length },
                { key: "upd", label: "可更新", value: outdatedCells.length },
                { key: "busy", label: "进行中", value: allCells.filter((c) => c.v.kind === "busy").length },
              ]}
            />
          )
        }
        actions={
          <button type="button" className="btn" onClick={refreshAll} disabled={checking}>
            {checking ? "检查中…" : "刷新"}
          </button>
        }
      />
      <p className="pf-note">引擎（Claude Code / Codex）版本更新，以及执行节点镜像升级。</p>

      {nodes.error ? <ErrorBar error={readErr("节点列表读取失败：admin_node_list", nodes.error)} onRetry={nodes.reload} /> : null}
      {nodeVersions.error ? (
        <ErrorBar error={readErr("节点实测版本读取失败：admin_engine_node_versions", nodeVersions.error)} onRetry={nodeVersions.reload} />
      ) : null}
      {status.error ? <ErrorBar error={readErr("引擎更新状态读取失败：admin_engine_update_status", status.error)} onRetry={status.reload} /> : null}
      {pageErr ? <ErrorBar error={new Error(pageErr)} /> : null}

      {!wizard && (
        <Tabs<"engines" | "images">
          label="引擎与升级分区"
          value={tab}
          onChange={switchTab}
          items={[
            { key: "engines", label: "引擎版本" },
            { key: "images", label: "节点镜像" },
          ]}
        />
      )}

      {wizard ? (
        <UpgradeWizard
          nodes={nodeList}
          images={images}
          initial={{ step: wizard.step, version: wizard.version, nodeIds: wizard.nodeIds }}
          onCancel={() => setWizard(null)}
          onError={setPageErr}
          onStarted={(job: NodeUpgradeJob) => {
            setWizard(null);
            setJobId(job.id);
            overview.reload();
          }}
        />
      ) : tab === "engines" ? (
        <section className="upgrades-engines" aria-label="引擎版本">
          <div className="pf-toolbar">
            <span className="muted">
              {sel.size > 0 ? `已选 ${sel.size} 项` : null}
              {sel.size > 0 ? " / " : null}
              {outdatedCells.length} 项可更新
              {allLatest ? " / 全部是最新" : ""}
            </span>
            {anyActive && (
              <span className="pf-warn">
                更新进行中（{totalEntries - allEntries(status.data).filter(isEntryActive).length} 项已结束，{failedCount} 项失败），进度自动刷新
              </span>
            )}
            {!anyActive && failedCount > 0 && <span className="pf-warn">上一轮 {failedCount} 项失败，可在对应单元格里重试</span>}
          </div>
          <div className="pf-toolbar">
            <button
              type="button"
              className="btn"
              disabled={anyActive || outdatedCells.length === 0}
              title={dispatchLock}
              onClick={() => setSel(new Set(outdatedCells.map((c) => cellKey(c.nodeId, c.engine))))}
            >
              勾选全部可更新
            </button>
            {sel.size > 0 && (
              <button type="button" className="btn" onClick={() => setSel(new Set())}>
                清除选择
              </button>
            )}
            <button type="button" className="btn" onClick={() => void check()} disabled={checking}>
              {checking ? "检查中…" : "检查更新"}
            </button>
            <button
              type="button"
              className="btn"
              disabled={anyActive || nodeList.length === 0 || outdatedCells.length === 0}
              title={dispatchLock ?? (outdatedCells.length === 0 ? "没有可更新的引擎" : undefined)}
              onClick={() => setPending({ kind: "update", cells: allCells.map((c) => ({ nodeId: c.nodeId, engine: c.engine })) })}
            >
              全部更新
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={anyActive || selectedCells.length === 0}
              title={dispatchLock}
              onClick={() => setPending({ kind: "update", cells: selectedCells })}
            >
              更新所选（{selectedCells.length}）
            </button>
          </div>

          <div className="pu-matrix-wrap">
            <table className="table pu-matrix" aria-label="节点与引擎版本">
              <thead>
                <tr>
                  <th className="col-check" />
                  <th>节点</th>
                  {ENGINES.map((e) => {
                    const lv = latest(e);
                    return (
                      <th key={e}>
                        <div className="pu-engine-head">
                          <span>
                            {ENGINE_NAME[e]} · {lv ? `最新 ${lv}` : checking ? "检查中…" : "未检查"}
                          </span>
                          <MoreMenu
                            label={`${ENGINE_NAME[e]} 列操作`}
                            items={[
                              {
                                key: "sel",
                                label: nodeList.every((n) => sel.has(cellKey(n.id, e))) ? "清除本列选择" : "全选本列",
                                onSelect: () => toggleEngineAll(e),
                              },
                              {
                                key: "rb",
                                label: "全部回滚",
                                disabled: anyActive || !hasState(e),
                                disabledReason: anyActive ? dispatchLock : "没有可回滚的更新",
                                onSelect: () => setPending({ kind: "rollback", cells: [], wholeEngine: e }),
                              },
                            ]}
                          />
                        </div>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {nodes.data === undefined && (
                  <tr className="table-state">
                    <td colSpan={4}>
                      <span className="muted">{nodes.loading ? "加载中…" : "读取失败 · 重试"}</span>
                    </td>
                  </tr>
                )}
                {nodes.data && nodeList.length === 0 && (
                  <tr className="table-state">
                    <td colSpan={4}>
                      <span className="muted">还没有节点</span>
                    </td>
                  </tr>
                )}
                {nodeList.map((n) => {
                  const m = nodeStatusMark(n.status);
                  const rowOn = ENGINES.every((e) => sel.has(cellKey(n.id, e)));
                  return (
                    <tr key={n.id}>
                      <td className="col-check">
                        <input type="checkbox" aria-label={`选择 ${n.name} 整行`} checked={rowOn} onChange={() => toggleRow(n.id)} />
                      </td>
                      <th scope="row">
                        <div>{n.name}</div>
                        <StatusMark tone={m.tone}>{m.text}</StatusMark>
                      </th>
                      {ENGINES.map((e) => renderCell(n, e))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      ) : (
        <NodeImages
          nodes={nodeList}
          overview={overview.data}
          overviewErr={overview.error}
          reload={overview.reload}
          onUpgrade={openWizard}
          onError={setPageErr}
          jobId={jobId}
          onJobChange={setJobId}
        />
      )}

      <ImpactSheet
        open={!!pending}
        title={pendingSheetTitle}
        onClose={() => setPending(null)}
        busy={sheetBusy}
        who={sheetWho ?? ""}
        what={pending?.kind === "update" ? `引擎版本：${sheetWhat ?? ""}` : `引擎：${sheetWhat ?? ""}`}
        undo={pending?.kind === "update" ? "可在本页用「回滚」退回原版本" : "可再次更新到最新版本"}
        now={sheetBusy ? "处理中" : "未开始"}
        primary={{
          label: pending?.kind === "rollback" ? "开始回滚" : "开始更新",
          onClick: () => void runPending(),
          danger: pending?.kind === "rollback",
        }}
      >
        {pending && (
          <>
            {pending.kind === "update" &&
              pendingEngines.map((e) => {
                const lv = latest(e);
                const names = pendingCells
                  .filter((c) => c.engine === e)
                  .map((c) => {
                    const node = nodeList.find((n) => n.id === c.nodeId);
                    return `${node?.name ?? c.nodeId} ${installedOf(c.nodeId, e) ?? "版本未知"}`;
                  });
                return (
                  <p key={e}>
                    {ENGINE_NAME[e]}（→ {lv ?? "未知"}）：{names.join("、")}
                  </p>
                );
              })}
            <p>
              切换版本时会停止这些节点上正在跑的 {pendingEngines.map((e) => ENGINE_NAME[e]).join("、")} 进程，对应引擎正在跑的任务会中断。
            </p>
            {pending.kind === "update" && <p>继续吗？</p>}
          </>
        )}
      </ImpactSheet>
    </div>
  );
}

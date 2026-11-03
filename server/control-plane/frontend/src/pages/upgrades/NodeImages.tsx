// 节点镜像分区（spec-A 8.4）：节点版本、执行器状态、镜像上传与列表、升级任务与日志。
import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import {
  deleteNodeImage,
  getNodeUpgradeLog,
  type ControlPlaneNode,
  type NodeImage,
  type NodeUpgradeJob,
  type NodeUpgradeOverview,
} from "../../api";
import { useAuth } from "../../auth";
import { friendlyError } from "../../errors";
import { fmtDateTime, fmtTime, parseTime } from "../../format";
import { ConfirmDialog, Copyable, ErrorBar, RelTime, StatusMark, Table, useToast, type Column } from "../../ui";
import { fmtBytes, nodeStatusMark, pairImageFiles, uploadNodeImage, cmpVersion } from "./upgradeUtil";

const JOB_STATUS: Record<string, string> = {
  queued: "等待执行器领取",
  running: "执行中",
  succeeded: "已完成",
  failed: "失败",
};

/** 升级任务节点结果：results[node] ∈ succeeded | failed，没有记录即未完成。 */
function resultText(v: string | undefined): string {
  if (v === "succeeded") return "已升级";
  if (v === "failed") return "失败";
  return "未完成";
}

export function jobActive(job: NodeUpgradeJob): boolean {
  return job.status === "queued" || job.status === "running";
}

export function NodeImages({
  nodes,
  overview,
  onUpgrade,
  onError,
  reload,
  overviewErr,
  jobId,
  onJobChange,
}: {
  nodes: ControlPlaneNode[];
  overview: NodeUpgradeOverview | undefined;
  onUpgrade: (opts: { version?: string; nodeIds?: string[] }) => void;
  onError: (msg: string | null) => void;
  reload: () => void;
  overviewErr: unknown;
  jobId: string | null;
  onJobChange: (id: string) => void;
}) {
  const { token } = useAuth();
  const tk = token ?? "";
  const notify = useToast();
  const images = useMemo(
    () => [...(overview?.images ?? [])].sort((a, b) => (parseTime(b.uploaded_at)?.getTime() ?? 0) - (parseTime(a.uploaded_at)?.getTime() ?? 0)),
    [overview],
  );
  const latest: NodeImage | undefined = images[0];
  const jobs = useMemo(
    () => [...(overview?.jobs ?? [])].sort((a, b) => (parseTime(b.created_at)?.getTime() ?? 0) - (parseTime(a.created_at)?.getTime() ?? 0)),
    [overview],
  );
  const anyJobActive = jobs.some(jobActive);
  const upgrader = overview?.upgrader;
  const seen = parseTime(upgrader?.last_seen_at ?? null);
  const executorOnline = !!seen && Date.now() - seen.getTime() < 30_000;

  // 节点版本
  const versions = new Set(nodes.map((n) => n.server_version ?? "").filter(Boolean));
  const versionNote =
    nodes.length === 0
      ? null
      : versions.size <= 1
        ? `${nodes.length} 台节点版本一致`
        : `${nodes.length} 台节点跑着 ${versions.size} 个版本；控制面和节点要同版本，请统一升级`;

  // 上传
  const [uploading, setUploading] = useState<{ version: string; pct: number } | null>(null);
  const [pairErr, setPairErr] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const handleFiles = async (files: File[]) => {
    const pair = pairImageFiles(files);
    if (!pair.ok) {
      setPairErr(pair.message);
      return;
    }
    setPairErr(null);
    onError(null);
    setUploading({ version: pair.version, pct: 0 });
    try {
      const sigText = await pair.sig.text();
      await uploadNodeImage(tk, pair.version, pair.tar, sigText, (pct) =>
        setUploading((u) => (u ? { ...u, pct } : u)),
      );
      notify({ text: `镜像 ${pair.version} 已上传` });
      reload();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      onError(msg === "NETWORK" ? "网络错误，上传失败" : `上传失败：${msg || friendlyError(err)}`);
    } finally {
      setUploading(null);
    }
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    if (uploading) return;
    void handleFiles(Array.from(e.dataTransfer.files));
  };

  // 删除镜像（居中单步确认）
  const [delTarget, setDelTarget] = useState<NodeImage | null>(null);
  const [delBusy, setDelBusy] = useState(false);
  const [delErr, setDelErr] = useState<string | null>(null);
  const confirmDelete = async () => {
    if (!delTarget) return;
    setDelBusy(true);
    setDelErr(null);
    try {
      await deleteNodeImage(tk, delTarget.version);
      notify({ text: `镜像 ${delTarget.version} 已删除` });
      setDelTarget(null);
      reload();
    } catch (err) {
      setDelErr(`删除失败：admin_node_image_delete · ${friendlyError(err)}`);
    } finally {
      setDelBusy(false);
    }
  };

  // 升级任务
  const job = jobs.find((j) => j.id === jobId) ?? jobs[0];

  const imageColumns: Column<NodeImage>[] = [
    { key: "version", title: "版本", priority: 1, render: (i) => <span className="mono">{i.version}</span> },
    { key: "size", title: "大小", priority: 2, render: (i) => fmtBytes(i.size) },
    {
      key: "sha",
      title: "SHA256",
      priority: 3,
      render: (i) => (
        <Copyable value={i.sha256} mono>
          {i.sha256 ? `${i.sha256.slice(0, 12)}…` : "—"}
        </Copyable>
      ),
    },
    { key: "uploaded", title: "上传时间", priority: 2, render: (i) => <RelTime value={i.uploaded_at} /> },
    {
      key: "used",
      title: "在用节点",
      priority: 3,
      render: (i) => {
        const n = nodes.filter((x) => x.server_version === i.version).length;
        return n ? `${n} 台` : "—";
      },
    },
    {
      key: "act",
      title: "",
      align: "right",
      priority: 1,
      render: (i) => {
        const inUse = jobs.some((j) => jobActive(j) && j.version === i.version);
        return (
          <span className="pu-row-actions">
            <button
              type="button"
              className="btn"
              disabled={anyJobActive}
              title={anyJobActive ? "有升级任务在进行" : undefined}
              onClick={() => onUpgrade({ version: i.version })}
            >
              升级到此版本
            </button>
            <button
              type="button"
              className="btn"
              disabled={inUse}
              title={inUse ? "有进行中的升级任务使用该版本" : undefined}
              onClick={() => {
                setDelErr(null);
                setDelTarget(i);
              }}
            >
              删除
            </button>
          </span>
        );
      },
    },
  ];

  const nodeColumns: Column<ControlPlaneNode>[] = [
    { key: "name", title: "节点", priority: 1, render: (n) => n.name },
    {
      key: "status",
      title: "状态",
      priority: 2,
      render: (n) => {
        const m = nodeStatusMark(n.status);
        return <StatusMark tone={m.tone}>{m.text}</StatusMark>;
      },
    },
    {
      key: "version",
      title: "当前版本",
      priority: 1,
      render: (n) => {
        const cur = n.server_version ?? "";
        const behind = latest && cur && cmpVersion(cur, latest.version) === -1;
        return (
          <>
            <span className="mono">{cur || "未知"}</span>
            {behind && <span className="pu-muted"> · 可升级到 {latest?.version}</span>}
          </>
        );
      },
    },
    { key: "hb", title: "最后心跳", priority: 3, render: (n) => <RelTime value={n.last_heartbeat_at} /> },
    {
      key: "act",
      title: "",
      align: "right",
      priority: 1,
      render: (n) => (
        <button
          type="button"
          className="btn"
          disabled={!latest || anyJobActive}
          title={!latest ? "先上传节点镜像" : anyJobActive ? "有升级任务在进行" : undefined}
          onClick={() => onUpgrade({ nodeIds: [n.id] })}
        >
          升级…
        </button>
      ),
    },
  ];

  return (
    <div className="pu-images">
      {overviewErr ? (
        <ErrorBar error={new Error(`镜像信息读取失败：admin_node_upgrade_overview · ${friendlyError(overviewErr)}`)} onRetry={reload} />
      ) : null}

      <section className="pf-section" aria-label="节点版本">
        <div className="pf-section-head">
          <h2>节点版本</h2>
          {versionNote && <span className="muted">{versionNote}</span>}
        </div>
        <Table<ControlPlaneNode>
          label="节点版本"
          columns={nodeColumns}
          rows={nodes}
          rowKey={(n) => n.id}
          emptyText="还没有节点"
        />
      </section>

      <section className="pf-section" aria-label="节点镜像">
        <div className="pf-section-head">
          <h2>节点镜像</h2>
          <span className="muted">
            {!upgrader?.configured
              ? "升级执行器未配置"
              : `升级执行器 ${executorOnline ? "在线" : "离线"}${seen ? ` · 最后心跳 ${fmtTime(seen)}` : ""}`}
          </span>
        </div>
        <p className="pf-note">只接受发版私钥签过名的镜像包；升级时选中的节点会一起停服。</p>
        {!upgrader?.configured && overview && (
          <p className="pf-note pf-warn">
            控制面没有配置执行器令牌（AWB_UPGRADER_TOKEN），升级任务不会被执行。按 CP 部署手册部署 Node 升级执行器后再用。
          </p>
        )}
        {upgrader?.configured && !executorOnline && (
          <p className="pf-note pf-warn">
            {seen
              ? "执行器已失联，发起的升级会一直排队，直到它上线。"
              : "执行器还没连上控制面，发起的升级会一直排队，直到它上线。"}
          </p>
        )}

        <div className="pf-toolbar">
          <button type="button" className="btn btn-primary" disabled={!latest || anyJobActive} onClick={() => onUpgrade({})}>
            升级节点…
          </button>
          <button type="button" className="btn" disabled={!!uploading} onClick={() => fileRef.current?.click()}>
            {uploading ? `上传 ${uploading.version} ${uploading.pct}%` : "上传节点镜像"}
          </button>
          <input
            ref={fileRef}
            type="file"
            multiple
            accept=".tar,.sig"
            hidden
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = "";
              if (files.length) void handleFiles(files);
            }}
          />
        </div>

        <div
          className={`pu-dropzone${dragOver ? " is-over" : ""}`}
          role="button"
          tabIndex={0}
          aria-label="拖放节点镜像"
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={onDrop}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") fileRef.current?.click();
          }}
          onClick={() => !uploading && fileRef.current?.click()}
        >
          把发布包 images/ 里的 beatrice-execution-node-&lt;版本&gt;.tar 和同名 .sig 一起拖到这里上传
        </div>
        {pairErr && <p className="step-error">■ {pairErr}</p>}

        <Table<NodeImage>
          label="节点镜像"
          columns={imageColumns}
          rows={overview ? images : undefined}
          rowKey={(i) => i.version}
          emptyText="还没有上传节点镜像"
        />
      </section>

      {jobs.length > 0 && job && (
        <section className="pf-section" aria-label="升级任务">
          <div className="pf-section-head">
            <h2>升级任务</h2>
            {jobs.length > 1 && (
              <select className="input" aria-label="选择升级任务" value={job.id} onChange={(e) => onJobChange(e.target.value)}>
                {jobs.map((j) => (
                  <option key={j.id} value={j.id}>
                    {`${j.version} · ${fmtDateTime(j.created_at)}`}
                  </option>
                ))}
              </select>
            )}
          </div>
          <dl className="pf-kv">
            <dt>升级到的版本</dt>
            <dd className="mono">{job.version}</dd>
            <dt>状态</dt>
            <dd>{JOB_STATUS[job.status] ?? job.status}</dd>
            <dt>发起时间</dt>
            <dd>{fmtDateTime(job.created_at)}</dd>
            {job.finished_at && (
              <>
                <dt>结束时间</dt>
                <dd>{fmtDateTime(job.finished_at)}</dd>
              </>
            )}
          </dl>
          <ul className="pu-job-nodes">
            {job.node_ids.map((id) => {
              const name = nodes.find((n) => n.id === id)?.name ?? id;
              return (
                <li key={id}>
                  {name} {resultText(job.results?.[id])}
                </li>
              );
            })}
          </ul>
          {job.error && <p className="step-error">■ {job.error}</p>}
          <JobLog jobId={job.id} active={jobActive(job)} />
        </section>
      )}

      <ConfirmDialog
        open={!!delTarget}
        title={`删除镜像 ${delTarget?.version ?? ""}？`}
        body="镜像文件会从控制面删除，需要时得重新上传。"
        confirmLabel="删除"
        danger
        busy={delBusy}
        error={delErr}
        onConfirm={() => void confirmDelete()}
        onCancel={() => setDelTarget(null)}
      />
    </div>
  );
}

/** 升级日志：增量读取，任务未结束时每 2 秒读一次。 */
function JobLog({ jobId, active }: { jobId: string; active: boolean }) {
  const { token } = useAuth();
  const tk = token ?? "";
  const [text, setText] = useState("");
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    let timer: number | undefined;
    let offset = 0;
    let acc = "";
    setText("");
    const tick = async () => {
      try {
        const r = await getNodeUpgradeLog(tk, jobId, offset);
        if (!alive) return;
        offset = r.offset;
        acc += r.text ?? "";
        setText(acc);
        setErr(null);
        if (active) timer = window.setTimeout(tick, 2000);
      } catch (e) {
        if (!alive) return;
        setErr(`日志读取失败：admin_node_upgrade_log · ${friendlyError(e)}`);
        if (active) timer = window.setTimeout(tick, 2000);
      }
    };
    void tick();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [jobId, active, tk]);

  return (
    <div className="pu-log">
      <div className="pf-section-head">
        <h3>日志</h3>
      </div>
      {err && <p className="step-error">■ {err}</p>}
      <pre className="pu-log-text">{text || "暂无日志"}</pre>
    </div>
  );
}

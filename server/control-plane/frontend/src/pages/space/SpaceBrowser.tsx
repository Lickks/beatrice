// 空间浏览：一层层点进目录，子项按大小从大到小；勾选后移到回收站或立即释放。
// 节点数据目录只读，只能看。受保护的条目（会话记录、凭证、工作区根目录等）不能勾。
// TrashList：一个账号的回收站，能把一批放回原位置或提前清空。
import { useCallback, useEffect, useState } from "react";
import { spaceApi, type SpaceEntry, type SpaceMode, type SpaceTrashBatch } from "../../api";
import ConfirmDialog from "../../components/ConfirmDialog";
import { bytes, time } from "../../components/nodeResources";
import { EmptyState, ErrorBar, Section, toast } from "../../components/ui";
import { IconRefresh } from "../../icons";
import { errorText, MODE_LABEL, orderSummary, SKIP_REASON, TAG_LABEL, waitOrder } from "./shared";
import "../../styles/space.css";

type Target = { userId: string } | { nodeId: string };

export default function SpaceBrowser({ token, target, onCleaned }: { token: string; target: Target; onCleaned?: () => void }) {
  const readonly = "nodeId" in target;
  const [path, setPath] = useState("");
  const [entries, setEntries] = useState<SpaceEntry[] | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [confirm, setConfirm] = useState<SpaceMode | null>(null);
  const [busy, setBusy] = useState(false);
  const targetKey = "userId" in target ? `u:${target.userId}` : `n:${target.nodeId}`;

  const load = useCallback(async (at: string) => {
    setLoading(true);
    setError("");
    try {
      const result = await spaceApi.list(token, target, at);
      setEntries(result.entries);
      setPicked(new Set());
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, targetKey]);

  useEffect(() => { setPath(""); void load(""); }, [load]);

  const open = (to: string) => { setPath(to); void load(to); };
  const crumbs = path ? path.split("/") : [];
  const pickedEntries = (entries || []).filter((e) => picked.has(e.path));
  const pickedBytes = pickedEntries.reduce((sum, e) => sum + e.bytes, 0);
  const selectable = (entries || []).filter((e) => !e.protected);
  const toggle = (p: string) => setPicked((cur) => { const next = new Set(cur); if (next.has(p)) next.delete(p); else next.add(p); return next; });

  const clean = async (mode: SpaceMode) => {
    if (!("userId" in target)) return;
    setConfirm(null);
    setBusy(true);
    try {
      const order = await waitOrder(token, (await spaceApi.clean(token, mode, [{ user_id: target.userId, paths: [...picked] }])).id);
      const s = orderSummary(order);
      const reasons = order.results.flatMap((r) => r.skipped.map((x) => `${x.path}（${SKIP_REASON[x.reason] || x.reason}）`));
      toast(`${MODE_LABEL[mode]} ${s.cleaned} 项，腾出 ${bytes(order.freed_bytes)}${s.skipped ? `；跳过 ${s.skipped} 项：${reasons.slice(0, 3).join("、")}` : ""}${s.failed ? `；失败 ${s.failed} 项` : ""}`, { ms: s.skipped || s.failed ? 8000 : undefined });
      onCleaned?.();
      await load(path);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section
      title={readonly ? "节点数据目录（只读）" : "空间浏览"}
      desc={readonly ? "节点自己的数据（引擎运行时、日志等）由节点自动回收，这里只能看。" : "按大小从大到小。会话记录、凭证、工作区根目录、.claude / .codex / .agents 受保护，不能勾。"}
      plain
      actions={
        <>
          {!readonly && (
            <>
              <button type="button" className="secondary sm" disabled={busy || !picked.size} onClick={() => setConfirm("trash")}>移到回收站</button>
              <button type="button" className="danger sm" disabled={busy || !picked.size} onClick={() => setConfirm("purge")}>立即释放</button>
            </>
          )}
          <button type="button" className="secondary sm" disabled={loading || busy} onClick={() => void load(path)}><IconRefresh />刷新</button>
        </>
      }
    >
      {error && <ErrorBar onRetry={() => void load(path)}>{error}</ErrorBar>}
      <p className="space-crumbs">
        <button type="button" className="space-link" onClick={() => open("")}>{readonly ? "数据目录" : "个人目录"}</button>
        {crumbs.map((part, i) => (
          <span key={i}> / <button type="button" className="space-link" onClick={() => open(crumbs.slice(0, i + 1).join("/"))}>{part}</button></span>
        ))}
        {picked.size > 0 && <span className="muted"> · 已选 {picked.size} 项，{bytes(pickedBytes)}</span>}
      </p>
      <div className="ltable">
        <table className="mp-t">
          <thead>
            <tr>
              {!readonly && (
                <th className="w-3">
                  <input
                    type="checkbox"
                    aria-label="全选"
                    disabled={!selectable.length}
                    checked={!!selectable.length && selectable.every((e) => picked.has(e.path))}
                    onChange={(ev) => setPicked(ev.target.checked ? new Set(selectable.map((e) => e.path)) : new Set())}
                  />
                </th>
              )}
              <th>名称</th>
              <th>类别</th>
              <th className="r">大小</th>
              <th>修改时间</th>
            </tr>
          </thead>
          <tbody>
            {(entries || []).map((entry) => (
              <tr key={entry.path}>
                {!readonly && (
                  <td>
                    <input type="checkbox" aria-label={`选择 ${entry.name}`} disabled={entry.protected} checked={picked.has(entry.path)} onChange={() => toggle(entry.path)} />
                  </td>
                )}
                <td className="mono">
                  {entry.type === "dir" ? <button type="button" className="space-link" onClick={() => open(entry.path)}>{entry.name}/</button> : entry.name}
                  {entry.type === "link" && <span className="muted"> → 软链</span>}
                </td>
                <td><span className={`tag${entry.protected ? "" : " space-tag-" + entry.tag}`}>{TAG_LABEL[entry.tag]}</span></td>
                <td className="r num">{bytes(entry.bytes)}</td>
                <td className="muted">{time(entry.mtime * 1000)}</td>
              </tr>
            ))}
            {entries && !entries.length && <tr><td colSpan={5}><EmptyState>空目录</EmptyState></td></tr>}
            {!entries && <tr><td colSpan={5}><EmptyState loading={loading}>读取失败</EmptyState></td></tr>}
          </tbody>
        </table>
      </div>
      <ConfirmDialog
        open={confirm !== null}
        title={confirm === "purge" ? `立即释放 ${picked.size} 项？` : `把 ${picked.size} 项移到回收站？`}
        body={confirm === "purge"
          ? `共 ${bytes(pickedBytes)}，直接删除、不进回收站，不能恢复。有进程正在用的会跳过。`
          : `共 ${bytes(pickedBytes)}。回收站保留 72 小时，期间可以放回原位置；有进程正在用的会跳过。`}
        confirmLabel={confirm === "purge" ? "立即释放" : "移到回收站"}
        danger={confirm === "purge"}
        busy={busy}
        onConfirm={() => confirm && void clean(confirm)}
        onCancel={() => setConfirm(null)}
      />
    </Section>
  );
}

export function TrashList({ token, userId, rev = 0 }: { token: string; userId: string; rev?: number }) {
  const [batches, setBatches] = useState<SpaceTrashBatch[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [purging, setPurging] = useState<SpaceTrashBatch | null>(null);

  const load = useCallback(async () => {
    setError("");
    try {
      setBatches((await spaceApi.trash(token, userId)).batches);
    } catch (e) {
      setError(errorText(e));
    }
  }, [token, userId]);
  useEffect(() => { void load(); }, [load, rev]);

  const restore = async (batch: SpaceTrashBatch) => {
    setBusy(batch.id);
    try {
      const result = await spaceApi.restore(token, userId, batch.id);
      toast(`放回 ${result.restored.length} 项${result.skipped.length ? `，${result.skipped.length} 项原位置已有同名文件没放回` : ""}`);
      await load();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy("");
    }
  };

  const purge = async (batch: SpaceTrashBatch) => {
    setPurging(null);
    setBusy(batch.id);
    try {
      const result = await spaceApi.purgeTrash(token, userId, batch.id);
      toast(`已清空这一批，腾出 ${bytes(result.freed_bytes)}`);
      await load();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy("");
    }
  };

  return (
    <Section title="回收站" desc="每张清理单一批，保留 72 小时后由节点自动清空；不计入配额。" plain>
      {error && <ErrorBar onRetry={() => void load()}>{error}</ErrorBar>}
      <div className="ltable">
        <table className="mp-t">
          <thead><tr><th>清理单</th><th>内容</th><th className="r">大小</th><th>自动清空</th><th /></tr></thead>
          <tbody>
            {(batches || []).map((batch) => (
              <tr key={batch.id}>
                <td className="mono">{batch.id}</td>
                <td className="mono muted space-ellipsis" title={batch.entries.map((e) => e.path).join("\n")}>
                  {batch.entries.slice(0, 2).map((e) => e.path).join("、")}{batch.entries.length > 2 ? ` 等 ${batch.entries.length} 项` : ""}
                </td>
                <td className="r num">{bytes(batch.bytes)}</td>
                <td className="muted" title={`放入于 ${time(batch.created_at * 1000)}`}>{time(batch.expires_at * 1000)}</td>
                <td className="r nw">
                  <button type="button" className="secondary sm" disabled={!!busy} onClick={() => void restore(batch)}>放回</button>{" "}
                  <button type="button" className="quiet sm" disabled={!!busy} onClick={() => setPurging(batch)}>清空</button>
                </td>
              </tr>
            ))}
            {batches && !batches.length && <tr><td colSpan={5}><EmptyState>回收站是空的</EmptyState></td></tr>}
            {!batches && !error && <tr><td colSpan={5}><EmptyState loading /></td></tr>}
          </tbody>
        </table>
      </div>
      <ConfirmDialog
        open={purging !== null}
        title="提前清空这一批？"
        body={purging ? `共 ${bytes(purging.bytes)}，清空后不能再放回。` : ""}
        confirmLabel="清空"
        danger
        onConfirm={() => purging && void purge(purging)}
        onCancel={() => setPurging(null)}
      />
    </Section>
  );
}

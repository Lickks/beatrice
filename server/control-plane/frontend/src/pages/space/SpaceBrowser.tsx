// 空间浏览：文件树。点箭头就地展开，任意层勾选、跨目录累计，底部一条操作栏移到回收站或立即释放。
// 每行带大小条（占同层的比例）。勾工作区 = 清空里面的东西，工作区和会话留着。
// 节点数据目录只读；operators/ 下每个账号一行直接跳到账号的「空间」页签。
// TrashList：一个账号的回收站，能把一批放回原位置或提前清空。
import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { spaceApi, type SpaceEntry, type SpaceMode, type SpaceTrashBatch } from "../../api";
import ConfirmDialog from "../../components/ConfirmDialog";
import { bytes, time } from "../../components/nodeResources";
import { EmptyState, ErrorBar, Section, toast } from "../../components/ui";
import { IconChevron, IconRefresh } from "../../icons";
import { errorText, MODE_LABEL, orderSummary, REASON_LABEL, SKIP_REASON, TAG_LABEL, waitOrder } from "./shared";
import "../../styles/settings.css";
import "../../styles/space.css";

type Target = { userId: string } | { nodeId: string };

const isUnder = (path: string, dir: string) => path.startsWith(dir + "/");
const ACCOUNT_DIR = /^operators\/([^/]+)$/;

export default function SpaceBrowser({ token, target, onCleaned, accountIds = {} }: {
  token: string;
  target: Target;
  onCleaned?: () => void;
  /** 节点数据目录：operators/ 下的目录名 → 账号 id，用来跳到账号的「空间」页签 */
  accountIds?: Record<string, string>;
}) {
  const readonly = "nodeId" in target;
  const [kids, setKids] = useState<Record<string, SpaceEntry[]>>({});
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState<Set<string>>(new Set());
  const [picked, setPicked] = useState<Map<string, SpaceEntry>>(new Map());
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState<SpaceMode | null>(null);
  const [busy, setBusy] = useState(false);
  const targetKey = "userId" in target ? `u:${target.userId}` : `n:${target.nodeId}`;
  const openRef = useRef(open);
  openRef.current = open;

  const fetchDir = useCallback(async (path: string, refresh = false) => {
    setLoading((cur) => new Set(cur).add(path));
    try {
      const result = await spaceApi.list(token, target, path, refresh);
      setKids((cur) => ({ ...cur, [path]: result.entries }));
      return result.entries;
    } catch (e) {
      setError(errorText(e));
      return null;
    } finally {
      setLoading((cur) => { const next = new Set(cur); next.delete(path); return next; });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, targetKey]);

  /** 读根目录（refresh 时让节点重算），再把展开着的目录按层重读；第一次进来把 home、workspaces 展开 */
  const reload = useCallback(async (refresh: boolean, first = false) => {
    setError("");
    const root = await fetchDir("", refresh);
    if (!root) return;
    let expanded = openRef.current;
    if (first) {
      expanded = new Set(readonly ? [] : root.filter((e) => e.reason === "root" && e.type === "dir").map((e) => e.path));
      setOpen(expanded);
    }
    const paths = [...expanded].sort((a, b) => a.split("/").length - b.split("/").length);
    await Promise.all(paths.map((p) => fetchDir(p)));
  }, [fetchDir, readonly]);

  useEffect(() => {
    setKids({});
    setPicked(new Map());
    setOpen(new Set());
    void reload(false, true);
  }, [reload]);

  const toggleOpen = (entry: SpaceEntry) => {
    const next = new Set(open);
    if (next.has(entry.path)) {
      for (const p of next) if (p === entry.path || isUnder(p, entry.path)) next.delete(p);
    } else {
      next.add(entry.path);
      if (!kids[entry.path]) void fetchDir(entry.path);
    }
    setOpen(next);
  };

  const pickedUnder = (path: string) => [...picked.keys()].some((p) => isUnder(path, p));
  const togglePick = (entry: SpaceEntry) => setPicked((cur) => {
    const next = new Map(cur);
    if (next.has(entry.path)) next.delete(entry.path);
    else {
      for (const p of next.keys()) if (isUnder(p, entry.path)) next.delete(p);
      next.set(entry.path, entry);
    }
    return next;
  });

  const pickedList = [...picked.values()];
  const pickedBytes = pickedList.reduce((sum, e) => sum + e.bytes, 0);
  const pickedWorkspaces = pickedList.filter((e) => e.tag === "workspace").length;

  const clean = async (mode: SpaceMode) => {
    if (!("userId" in target)) return;
    setConfirm(null);
    setBusy(true);
    try {
      const order = await waitOrder(token, (await spaceApi.clean(token, mode, [{ user_id: target.userId, paths: [...picked.keys()] }])).id);
      const s = orderSummary(order);
      const reasons = order.results.flatMap((r) => r.skipped.map((x) => `${x.path}（${SKIP_REASON[x.reason] || x.reason}）`));
      toast(`${MODE_LABEL[mode]} ${s.cleaned} 项，腾出 ${bytes(order.freed_bytes)}${s.skipped ? `；跳过 ${s.skipped} 项：${reasons.slice(0, 3).join("、")}` : ""}${s.failed ? `；失败 ${s.failed} 项` : ""}`, { ms: s.skipped || s.failed ? 8000 : undefined });
      setPicked(new Map());
      onCleaned?.();
      await reload(false);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const cols = readonly ? 4 : 5;
  const renderLevel = (path: string, depth: number): ReactNode => {
    const entries = kids[path];
    if (!entries) {
      return <tr key={`${path}/~loading`}><td colSpan={cols} className="muted" style={{ paddingLeft: 12 + depth * 20 }}>{loading.has(path) ? "读取中…" : "读取失败"}</td></tr>;
    }
    if (!entries.length) {
      return <tr key={`${path}/~empty`}><td colSpan={cols} className="muted" style={{ paddingLeft: 12 + depth * 20 }}>空目录</td></tr>;
    }
    const total = entries.reduce((sum, e) => sum + e.bytes, 0) || 1;
    return entries.map((entry) => {
      const isDir = entry.type === "dir";
      const expanded = open.has(entry.path);
      const inherited = pickedUnder(entry.path);
      const selectable = !readonly && !entry.protected && !inherited;
      const reason = entry.reason && entry.reason !== "root" ? REASON_LABEL[entry.reason] : null;
      const accountDir = readonly ? ACCOUNT_DIR.exec(entry.path)?.[1] : undefined;
      const account = accountDir ? accountIds[accountDir] : undefined;
      return (
        <Fragment key={entry.path}>
          <tr className={picked.has(entry.path) || inherited ? "space-row-picked" : undefined}>
            {!readonly && (
              <td>
                {entry.reason !== "root" && (
                  <input
                    type="checkbox"
                    aria-label={`选择 ${entry.name}`}
                    disabled={!selectable && !picked.has(entry.path)}
                    checked={picked.has(entry.path) || inherited}
                    onChange={() => togglePick(entry)}
                  />
                )}
              </td>
            )}
            <td className="space-tree-name" style={{ paddingLeft: 4 + depth * 20 }}>
              {isDir ? (
                <button type="button" className="space-twisty" aria-expanded={expanded} aria-label={`${expanded ? "收起" : "展开"} ${entry.name}`} onClick={() => toggleOpen(entry)}>
                  <IconChevron className={expanded ? "" : "space-twisty-closed"} />
                </button>
              ) : <span className="space-twisty" />}
              <span className="mono space-ellipsis-name" title={entry.path} onClick={isDir ? () => toggleOpen(entry) : undefined} style={isDir ? { cursor: "pointer" } : undefined}>
                {entry.name}{isDir ? "/" : ""}
              </span>
              {entry.type === "link" && <span className="muted"> → 软链</span>}
              {account && <Link className="link space-acct" to={`/operators/${encodeURIComponent(account)}?tab=space`}>去清理</Link>}
            </td>
            <td>
              {reason ? <span className="tag" title={reason[1]}>{reason[0]}</span>
                : entry.reason === "root" ? null
                : <span className={`tag space-tag-${entry.tag}`} title={entry.tag === "workspace" ? "勾选会清空里面的文件，工作区本身和会话保留" : undefined}>{TAG_LABEL[entry.tag]}</span>}
            </td>
            <td className="r num">
              <span className="space-size">{bytes(entry.bytes)}<i style={{ width: `${Math.max(2, Math.round((entry.bytes / total) * 100))}%` }} /></span>
            </td>
            <td className="muted nw">{time(entry.mtime * 1000)}</td>
          </tr>
          {isDir && expanded && renderLevel(entry.path, depth + 1)}
        </Fragment>
      );
    });
  };

  const rootLoaded = !!kids[""];
  return (
    <Section
      title={readonly ? "节点数据目录（只读）" : "空间浏览"}
      desc={readonly
        ? "节点自己的数据（引擎运行时、日志等）由节点维护，这里只看占用。各账号的文件在 operators/ 下，点「去清理」到账号页处理。"
        : "点箭头展开，任意层都能勾选。会话记录、凭证、回收站和 home 下的 .claude / .codex / .agents 不能删；勾工作区会清空里面的文件，工作区和会话保留。"}
      plain
      actions={<button type="button" className="secondary sm" disabled={busy || loading.size > 0} onClick={() => void reload(true)}><IconRefresh />刷新</button>}
    >
      {error && <ErrorBar onRetry={() => void reload(false)}>{error}</ErrorBar>}
      <div className="ltable">
        <table className="mp-t space-tree">
          <thead>
            <tr>
              {!readonly && <th className="w-3" />}
              <th>名称</th>
              <th>类别</th>
              <th className="r space-size-h">大小</th>
              <th>修改时间</th>
            </tr>
          </thead>
          <tbody>
            {rootLoaded ? renderLevel("", 0) : <tr><td colSpan={cols}><EmptyState loading={loading.has("")}>读取失败</EmptyState></td></tr>}
          </tbody>
        </table>
      </div>
      {!readonly && picked.size > 0 && (
        <div className="mp-dirtybar space-selbar">
          <span>已选 {picked.size} 项，共 <b className="num">{bytes(pickedBytes)}</b>{pickedWorkspaces ? `（含 ${pickedWorkspaces} 个工作区，清空里面的文件）` : ""}</span>
          <button type="button" className="quiet sm" disabled={busy} onClick={() => setPicked(new Map())}>清空选择</button>
          <button type="button" className="secondary sm" disabled={busy} onClick={() => setConfirm("trash")}>移到回收站</button>
          <button type="button" className="danger sm" disabled={busy} onClick={() => setConfirm("purge")}>立即释放</button>
        </div>
      )}
      <ConfirmDialog
        open={confirm !== null}
        title={confirm === "purge" ? `立即释放 ${picked.size} 项？` : `把 ${picked.size} 项移到回收站？`}
        body={`${pickedWorkspaces ? `其中 ${pickedWorkspaces} 个工作区会被清空，工作区本身和会话保留。` : ""}${confirm === "purge"
          ? `共 ${bytes(pickedBytes)}，直接删除、不进回收站，不能恢复。有进程正在用的会跳过。`
          : `共 ${bytes(pickedBytes)}。回收站保留 72 小时，期间可以放回原位置；有进程正在用的会跳过。`}`}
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

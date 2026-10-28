// 右侧编辑页：版本信息、平台安装包、更新公告、分发；顶部是状态和主操作。
import { useEffect, useMemo, useState } from "react";
import { rpc } from "../../api";
import ConfirmDialog from "../../components/ConfirmDialog";
import { Card, EmptyState, ErrorBar, StatusDot, toast } from "../../components/ui";
import { todayISO, errText } from "../insights/format";
import AssetsEditor from "./AssetsEditor";
import NoticeEditor from "./NoticeEditor";
import {
  PLATFORMS,
  editableAll,
  emptyContent,
  publishChecks,
  releaseFrom,
  serializeAll,
  statusOf,
  type Assets,
  type NoticeContent,
  type Release,
} from "./model";

type Confirm = "publish" | "withdraw" | null;

export default function ReleaseEditor({
  token,
  release,
  currentVersion,
  onSaved,
  onChanged,
  onDirty,
}: {
  token: string;
  /** null = 新建 */
  release: Release | null;
  currentVersion: string | null;
  onSaved: (version: string) => void;
  onChanged: () => void;
  onDirty: (dirty: boolean) => void;
}) {
  const existing = release?.version ?? null;
  const [loaded, setLoaded] = useState(!existing);
  const [loadErr, setLoadErr] = useState("");
  const [err, setErr] = useState("");
  const [status, setStatus] = useState<Release["status"]>(release?.status ?? "draft");
  const [version, setVersion] = useState(existing ?? "");
  const [date, setDate] = useState(release?.date ?? todayISO());
  const [assets, setAssets] = useState<Assets>({});
  const [content, setContent] = useState<NoticeContent>(emptyContent());
  const [baseline, setBaseline] = useState("");
  const [uploading, setUploading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [busy, setBusy] = useState(false);

  const apply = (r: Release) => {
    const nextAssets = r.assets ?? {};
    const nextContent = editableAll(r.contentByLocale);
    setStatus(r.status);
    setVersion(r.version);
    setDate(r.date);
    setAssets(nextAssets);
    setContent(nextContent);
    setBaseline(JSON.stringify({ date: r.date, assets: nextAssets, content: serializeAll(nextContent) }));
    setLoaded(true);
  };

  useEffect(() => {
    if (!existing) {
      setBaseline(JSON.stringify({ date, assets: {}, content: serializeAll(emptyContent()) }));
      return;
    }
    let alive = true;
    rpc(token, "admin_client_release_get", { version: existing })
      .then((res) => alive && apply(releaseFrom(res) ?? (release as Release)))
      .catch((e) => alive && setLoadErr(errText(e)));
    return () => {
      alive = false;
    };
    // 父级用 key 切换版本，这里只在挂载时加载一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const snapshot = useMemo(() => JSON.stringify({ date, assets, content: serializeAll(content) }), [date, assets, content]);
  const modified = loaded && snapshot !== baseline;
  useEffect(() => onDirty(modified), [modified, onDirty]);
  useEffect(() => () => onDirty(false), [onDirty]);

  const readOnly = status === "published";
  const isCurrent = existing !== null && currentVersion === existing;
  const checks = publishChecks({ version, assets, content, uploading });
  const blocked = checks.filter((c) => c.blocking && !c.ok);
  const stat = statusOf({ status }, isCurrent);

  const save = async () => {
    setSaving(true);
    setErr("");
    try {
      await rpc(token, "admin_client_release_save", {
        version: version.trim(),
        date,
        assets,
        contentByLocale: serializeAll(content),
      });
      toast(`版本 ${version.trim()} 已保存`);
      setBaseline(snapshot);
      if (!existing) onSaved(version.trim());
      else onChanged();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setSaving(false);
    }
  };

  const run = async () => {
    if (!confirm || !existing) return;
    setBusy(true);
    setErr("");
    try {
      await rpc(token, confirm === "publish" ? "admin_client_release_publish" : "admin_client_release_withdraw", { version: existing });
      toast(`版本 ${existing} ${confirm === "publish" ? "已发布" : "已撤回"}`);
      setConfirm(null);
      setStatus(confirm === "publish" ? "published" : "withdrawn");
      onChanged();
    } catch (e) {
      setErr(errText(e));
      setConfirm(null);
    } finally {
      setBusy(false);
    }
  };

  if (loadErr) return <ErrorBar>{loadErr}</ErrorBar>;
  if (!loaded) return <Card><EmptyState loading>加载中…</EmptyState></Card>;

  const publishReason = !existing
    ? "先保存草稿，再发布"
    : modified
      ? "有未保存的修改，先保存草稿"
      : blocked.length
        ? `发布前检查未通过：${blocked.map((c) => c.label).join("；")}`
        : "";

  const distribution = readOnly
    ? isCurrent
      ? "本版本是当前分发版本，符合平台的客户端可检测并下载。"
      : "历史版本：已被更新的版本取代，不再作为分发目标。"
    : status === "withdrawn"
      ? "已撤回：停止继续分发，已安装的客户端不会降级。修改后可重新保存草稿并发布。"
      : "草稿：发布后，符合平台的客户端才可检测并下载该版本。";

  return (
    <div className="rel-editor">
      <div className="rel-head">
        <div className="rel-title">
          <h2>{existing ? `v${existing}` : "新建发版"}</h2>
          {existing && <StatusDot tone={stat.tone}>{stat.label}</StatusDot>}
          {modified && existing && <span className="rel-dirty">有未保存的修改</span>}
        </div>
        <div className="rel-actions">
          {!readOnly && (
            <button type="button" className="secondary" onClick={() => void save()} disabled={saving || uploading || !version.trim() || !date || (Boolean(existing) && !modified)}>
              {saving ? "保存中…" : "保存草稿"}
            </button>
          )}
          {!readOnly && (
            <button type="button" onClick={() => setConfirm("publish")} disabled={Boolean(publishReason) || saving} title={publishReason || undefined}>
              发布
            </button>
          )}
          {isCurrent && (
            <button type="button" className="danger" onClick={() => setConfirm("withdraw")}>
              撤回
            </button>
          )}
        </div>
      </div>
      {err && <ErrorBar>{err}</ErrorBar>}
      {readOnly && <p className="muted rel-note">已发布的版本不能再修改；要改内容请先撤回，或发布新版本。</p>}

      {!readOnly && (
        <Card className="rel-checks">
          <div className="sec-t">发布前检查</div>
          <ul>
            {checks.map((c) => (
              <li key={c.key} className={c.ok ? "ok" : c.blocking ? "bad" : "warn"}>
                <i aria-hidden>{c.ok ? "✓" : "✗"}</i>
                <span>
                  {c.label}
                  {c.detail && <em>{c.detail}</em>}
                </span>
              </li>
            ))}
          </ul>
          {publishReason && <p className="muted">发布按钮不可用：{publishReason}</p>}
        </Card>
      )}

      <Card className="rel-sec">
        <div className="sec-t">版本信息</div>
        <div className="rel-form">
          <label>
            版本
            <input
              value={version}
              onChange={(e) => setVersion(e.target.value)}
              placeholder="1.2.3"
              aria-label="版本"
              disabled={Boolean(existing) || Object.keys(assets).length > 0}
            />
            {!existing && Object.keys(assets).length > 0 && <small className="muted">已上传安装包，改版本号需重新新建</small>}
          </label>
          <label>
            发布日期
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} aria-label="发布日期" disabled={readOnly} />
          </label>
        </div>
      </Card>

      <Card className="rel-sec">
        <div className="sec-t">
          平台安装包<span className="ins-sub">只支持 ZIP；{version.trim() ? "单个文件过大会被拒绝" : "先填写版本号再上传"}</span>
        </div>
        <AssetsEditor token={token} version={version} assets={assets} onAssets={(fn) => setAssets(fn)} onBusy={setUploading} readOnly={readOnly} />
      </Card>

      <Card className="rel-sec">
        <div className="sec-t">更新公告</div>
        <NoticeEditor version={version} date={date} content={content} onChange={setContent} readOnly={readOnly} />
      </Card>

      <Card className="rel-sec">
        <div className="sec-t">分发</div>
        <dl className="rel-dist">
          <dt>本版本</dt>
          <dd>{distribution}</dd>
          <dt>当前分发版本</dt>
          <dd>{currentVersion ? `v${currentVersion}` : "尚无已发布版本"}</dd>
          <dt>覆盖平台</dt>
          <dd>{PLATFORMS.filter((p) => assets[p]).join("、") || "未上传安装包"}</dd>
        </dl>
      </Card>

      <ConfirmDialog
        open={confirm !== null}
        title={confirm === "publish" ? "发布版本" : "撤回版本"}
        body={
          confirm === "publish"
            ? `发布 ${existing} 后，符合平台的客户端将可检测并下载该版本。`
            : `撤回 ${existing} 后将停止继续分发，已安装客户端不会降级。`
        }
        confirmLabel={confirm === "publish" ? "确认发布" : "确认撤回"}
        danger={confirm === "withdraw"}
        busy={busy}
        onConfirm={() => void run()}
        onCancel={() => setConfirm(null)}
      />
    </div>
  );
}

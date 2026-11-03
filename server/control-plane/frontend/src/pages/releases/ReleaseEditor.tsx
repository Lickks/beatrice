/**
 * 唯一主角：这个版本能不能发布（发布前检查的阻断项）。
 * 唯一主动作：发布。发布进影响单；未满足检查时只能保存草稿。已发布的版本只读。
 */
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { listClientReleases, rpc, type ClientRelease } from "../../api";
import { useAuth } from "../../auth";
import { friendlyError } from "../../errors";
import {
  ConfirmDialog,
  Copyable,
  EmptyState,
  ErrorBar,
  ImpactSheet,
  MoreMenu,
  PageHeader,
  StatusMark,
  useToast,
} from "../../ui";
import { useLeaveGuard } from "../../ui/hooks";
import { localISO } from "../usage/format";
import { useRead } from "../usage/useRead";
import { NoticeEditor } from "./NoticeEditor";
import {
  contentFromDraft,
  draftFromContent,
  emptyDraft,
  isNoticeComplete,
  noticeSnapshot,
  type LooseContent,
  type Notice,
} from "./noticeDraft";
import {
  assetName,
  countUploaded,
  fmtReleaseBytes,
  PLATFORMS,
  releaseStatus,
  STATUS_TONE,
  statusLabel,
  type Asset,
  type Assets,
  type Platform,
  type ReleaseStatus,
} from "./releaseUtil";
import { uploadClientAsset, UploadCancelled } from "./uploadAsset";

type Form = { version: string; date: string; assets: Assets; notice: Notice };

const EXPLAIN: Record<ReleaseStatus, string> = {
  current:
    "本版本是当前分发版本，符合平台的客户端可检测并下载。已发布的版本不能再修改；要改内容请先撤回，或发布新版本。",
  published: "历史版本：已被更新的版本取代，不再作为分发目标。已发布的版本不能再修改。",
  withdrawn: "已撤回：停止继续分发，已安装的客户端不会降级。修改后可重新保存草稿并发布。",
  draft: "草稿：发布后，符合平台的客户端才可检测并下载该版本。",
};

const emptyForm = (): Form => ({
  version: "",
  date: localISO(),
  assets: {},
  notice: { "zh-CN": emptyDraft(), en: emptyDraft() },
});

function fromRelease(r: ClientRelease): Form {
  const content = (r.contentByLocale ?? r.content_by_locale ?? {}) as Record<string, LooseContent | undefined>;
  return {
    version: r.version,
    date: r.date ?? "",
    assets: (r.assets ?? {}) as Assets,
    notice: { "zh-CN": draftFromContent(content["zh-CN"]), en: draftFromContent(content.en) },
  };
}

function snapshot(f: Form): string {
  return JSON.stringify({
    version: f.version,
    date: f.date,
    assets: f.assets,
    zh: noticeSnapshot(f.notice["zh-CN"]),
    en: noticeSnapshot(f.notice.en),
  });
}

function pickRelease(raw: unknown): ClientRelease {
  const r = raw as { release?: ClientRelease } & ClientRelease;
  return r.release ?? r;
}

export function ReleaseEditor({
  version,
  isNew,
  onDirtyChange,
}: {
  version: string | null;
  isNew: boolean;
  /** 有没有未保存修改，给外壳做离开确认用 */
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const token = useAuth().token ?? "";
  const navigate = useNavigate();
  const toast = useToast();

  const detail = useRead<unknown>(
    () => (isNew || !version ? Promise.resolve(null) : rpc(token, "admin_client_release_get", { version })),
    [token, version, isNew]
  );
  const list = useRead(() => listClientReleases(token), [token]);
  const rel = detail.data ? pickRelease(detail.data) : undefined;
  const current = list.data?.current_version ?? null;
  const st: ReleaseStatus = rel ? releaseStatus(rel, current) : "draft";
  const published = !isNew && rel?.status === "published";

  const [form, setForm] = useState<Form>(emptyForm);
  const [baseline, setBaseline] = useState("");
  useEffect(() => {
    if (isNew) {
      const f = emptyForm();
      setForm(f);
      setBaseline(snapshot(f));
    } else if (rel) {
      const f = fromRelease(rel);
      setForm(f);
      setBaseline(snapshot(f));
    }
    // 只在读到的数据变化时回填表单
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isNew, detail.data]);
  const dirty = snapshot(form) !== baseline;
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  // 安装包上传
  const [progress, setProgress] = useState<Partial<Record<Platform, number>>>({});
  const [uploadErr, setUploadErr] = useState<Partial<Record<Platform, string>>>({});
  const cancels = useRef<Partial<Record<Platform, () => void>>>({});
  useEffect(
    () => () => {
      // 离开编辑页（或切换版本）中止全部上传
      Object.values(cancels.current).forEach((c) => c?.());
    },
    []
  );
  const uploading = Object.keys(progress).length > 0;
  const setP = (p: Platform, v?: number) =>
    setProgress((s) => {
      const n = { ...s };
      if (v === undefined) delete n[p];
      else n[p] = v;
      return n;
    });
  const setE = (p: Platform, msg?: string) =>
    setUploadErr((s) => {
      const n = { ...s };
      if (msg === undefined) delete n[p];
      else n[p] = msg;
      return n;
    });
  const pickFile = (p: Platform, file: File) => {
    if (!/\.zip$/i.test(file.name)) {
      setE(p, "仅支持 ZIP 文件");
      return;
    }
    setE(p);
    setP(p, 0);
    const up = uploadClientAsset({
      token,
      version: form.version.trim(),
      platform: p,
      file,
      onProgress: (v) => setP(p, v),
    });
    cancels.current[p] = up.cancel;
    up.promise
      .then(
        (asset: Asset) => setForm((f) => ({ ...f, assets: { ...f.assets, [p]: asset } })),
        (err: unknown) => setE(p, err instanceof UploadCancelled ? err.message : friendlyError(err))
      )
      .finally(() => {
        setP(p);
        delete cancels.current[p];
      });
  };
  const cancelUpload = (p: Platform) => cancels.current[p]?.();

  // 发布前检查
  const uploadedCount = countUploaded(form.assets);
  const missing = PLATFORMS.filter((p) => !form.assets[p]);
  const checks = [
    { ok: !!form.version.trim(), text: "已填写版本号" },
    {
      ok: uploadedCount >= 1,
      text: uploadedCount === 0 ? "至少上传一个平台的安装包" : `已上传 ${uploadedCount}/4 个平台安装包`,
      sub: missing.length ? `${missing.join("、")} 未上传，这些平台的客户端不会收到本次更新` : undefined,
    },
    { ok: isNoticeComplete(form.notice["zh-CN"]), text: "简体中文公告填写完整（至少一个主题，且每个主题都有标题）" },
    { ok: isNoticeComplete(form.notice.en), text: "English 公告填写完整（至少一个主题，且每个主题都有标题）" },
    { ok: !uploading, text: "安装包上传已结束" },
  ];
  const failing = checks.filter((c) => !c.ok).length;

  // 保存 / 发布 / 撤回
  const verName = isNew ? form.version.trim() : rel?.version ?? "";
  const [saving, setSaving] = useState(false);
  const canSave =
    !published && !!form.version.trim() && !!form.date && (isNew || dirty) && !uploading && !saving;
  const [sheet, setSheet] = useState(false);
  const [sheetErr, setSheetErr] = useState<string | null>(null);
  const [publishing, setPublishing] = useState(false);
  const canPublish = !isNew && !published && !dirty && failing === 0 && !uploading && !publishing;
  const publishHint = canPublish
    ? ""
    : isNew
      ? "发布不可用：先保存草稿，再发布"
      : dirty
        ? "发布不可用：有未保存的修改，先保存草稿"
        : failing
          ? `发布前检查还差 ${failing} 项`
          : "";
  const [withdrawOpen, setWithdrawOpen] = useState(false);
  const [withdrawing, setWithdrawing] = useState(false);
  const [withdrawErr, setWithdrawErr] = useState<string | null>(null);

  const save = async () => {
    setSaving(true);
    const v = form.version.trim();
    try {
      await rpc(token, "admin_client_release_save", {
        version: v,
        date: form.date,
        assets: form.assets,
        contentByLocale: {
          "zh-CN": contentFromDraft(form.notice["zh-CN"]),
          en: contentFromDraft(form.notice.en),
        },
      });
      toast({ text: `版本 ${v} 已保存` });
      list.reload();
      if (isNew) navigate(`/client-releases?v=${encodeURIComponent(v)}`, { replace: true });
      else detail.reload();
    } catch (err) {
      toast({ text: friendlyError(err), tone: "error" });
    } finally {
      setSaving(false);
    }
  };

  const publish = async () => {
    setPublishing(true);
    setSheetErr(null);
    try {
      await rpc(token, "admin_client_release_publish", { version: verName });
      toast({ text: `版本 ${verName} 已发布` });
      setSheet(false);
      detail.reload();
      list.reload();
    } catch (err) {
      setSheetErr(friendlyError(err));
    } finally {
      setPublishing(false);
    }
  };

  const withdraw = async () => {
    setWithdrawing(true);
    setWithdrawErr(null);
    try {
      await rpc(token, "admin_client_release_withdraw", { version: verName });
      toast({ text: `版本 ${verName} 已撤回` });
      setWithdrawOpen(false);
      detail.reload();
      list.reload();
    } catch (err) {
      setWithdrawErr(friendlyError(err));
    } finally {
      setWithdrawing(false);
    }
  };

  // 未保存修改：离开（侧栏、前进后退、返回链接、关闭刷新）由外壳的 useLeaveGuard 拦；导入覆盖在这里确认
  const { dialog: leaveDialog } = useLeaveGuard(dirty);
  const [overwrite, setOverwrite] = useState<(() => void) | null>(null);
  const guard = (run: () => void) => {
    if (dirty) setOverwrite(() => run);
    else run();
  };

  const backLink = (
    <div className="rel-back">
      {leaveDialog}
      <Link to="/client-releases" className="back-link">
        ‹ 客户端发版
      </Link>
    </div>
  );

  const notFound =
    !isNew && !!version && list.data !== undefined && !(list.data.items ?? []).some((r) => r.version === version);
  const ready = isNew || rel !== undefined;
  const statusShown = isNew || (st === "draft" && dirty) ? "草稿（未保存）" : statusLabel(st);
  const statusTone = isNew || (st === "draft" && dirty) ? "off" : STATUS_TONE[st];

  if (notFound) {
    return (
      <>
        {backLink}
        <p className="empty-line">没有找到版本 {version}。</p>
      </>
    );
  }
  if (!ready) {
    return (
      <>
        {backLink}
        {detail.error !== undefined ? <ErrorBar error={detail.error} /> : <EmptyState loading text="" />}
      </>
    );
  }

  return (
    <>
      {backLink}
      <PageHeader
        title={isNew ? "新建发版" : `v${verName}`}
        readout={
          !isNew ? (
            <>
              <StatusMark tone={statusTone}>{statusShown}</StatusMark>
              {dirty && <span className="muted-line">有未保存的修改</span>}
            </>
          ) : undefined
        }
        actions={
          !isNew && st === "current" ? (
            <MoreMenu items={[{ key: "withdraw", label: "撤回此版本", danger: true, onSelect: () => setWithdrawOpen(true) }]} />
          ) : undefined
        }
      />

      <section className="panel">
        <div className="field-row">
          <label className="field">
            <span>版本</span>
            {isNew && uploadedCount === 0 ? (
              <input
                className="input"
                placeholder="1.2.3"
                value={form.version}
                onChange={(e) => setForm((f) => ({ ...f, version: e.target.value }))}
              />
            ) : (
              <span className="mono">{form.version}</span>
            )}
          </label>
          <label className="field">
            <span>发布日期</span>
            <input
              className="input"
              type="date"
              value={form.date}
              disabled={published}
              onChange={(e) => setForm((f) => ({ ...f, date: e.target.value }))}
            />
          </label>
        </div>
        {isNew && uploadedCount > 0 && <p className="muted-line">已上传安装包，改版本号需重新新建</p>}
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>平台安装包</h2>
          <span className="muted-line">
            只支持 ZIP；单个文件过大会被拒绝{!form.version.trim() && "；先填写版本号再上传"}
          </span>
        </div>
        <ul className="asset-list">
          {PLATFORMS.map((p) => (
            <AssetRow
              key={p}
              platform={p}
              asset={form.assets[p]}
              progress={progress[p]}
              error={uploadErr[p]}
              hasVersion={!!form.version.trim()}
              editable={!published}
              onPick={(f) => pickFile(p, f)}
              onCancel={() => cancelUpload(p)}
            />
          ))}
        </ul>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>更新公告</h2>
        </div>
        <NoticeEditor
          notice={form.notice}
          readOnly={published}
          version={form.version}
          date={form.date}
          onChange={(n) => setForm((f) => ({ ...f, notice: n }))}
          guard={guard}
        />
      </section>

      <section className="panel rel-status">
        <p>
          <StatusMark tone={statusTone}>{statusShown}</StatusMark>
        </p>
        <p className="muted-line">{EXPLAIN[isNew ? "draft" : st]}</p>

        {!published && (
          <>
            <h3 className="rel-h3">发布前检查</h3>
            <ul className="precheck">
              {checks.map((c) => (
                <li key={c.text} className={c.ok ? "tone-ok" : "tone-bad"}>
                  {c.ok ? "✓" : "■"} {c.text}
                  {c.sub && <div className="muted-line">{c.sub}</div>}
                </li>
              ))}
            </ul>
            <div className="rel-actions">
              <button type="button" className="btn" disabled={!canSave} onClick={save}>
                {saving ? "保存中…" : "保存草稿"}
              </button>
              <button type="button" className="btn btn-primary" disabled={!canPublish} onClick={() => setSheet(true)}>
                发布
              </button>
              {publishHint && <span className="muted-line">{publishHint}</span>}
            </div>
          </>
        )}
      </section>

      <ImpactSheet
        open={sheet}
        title="发布版本"
        onClose={() => setSheet(false)}
        busy={publishing}
        who="所有客户端用户"
        what={`v${verName}，${uploadedCount}/4 个平台安装包，中英文更新公告`}
        undo="可撤回此版本，但已升级的客户端不会回退"
        now={publishing ? "处理中" : "未开始"}
        error={sheetErr}
        primary={{ label: "确认发布", onClick: publish }}
      >
        <p>发布后，符合平台的客户端将可检测并下载该版本，客户端会被强制升级到这个版本。</p>
        {missing.length > 0 && <p className="muted-line">{missing.join("、")} 未上传，这些平台的客户端不会收到本次更新。</p>}
      </ImpactSheet>

      <ConfirmDialog
        open={withdrawOpen}
        title="撤回版本"
        body={`撤回 ${verName} 后将停止继续分发，已安装客户端不会降级。`}
        confirmLabel="确认撤回"
        danger
        busy={withdrawing}
        error={withdrawErr}
        onConfirm={withdraw}
        onCancel={() => setWithdrawOpen(false)}
      />

      <ConfirmDialog
        open={overwrite !== null}
        title="覆盖未保存的修改"
        body="导入会替换两种语言的全部公告内容，当前未保存的修改会丢失。"
        confirmLabel="导入并覆盖"
        danger
        onConfirm={() => {
          const run = overwrite;
          setOverwrite(null);
          run?.();
        }}
        onCancel={() => setOverwrite(null)}
      />
    </>
  );
}

function AssetRow({
  platform,
  asset,
  progress,
  error,
  hasVersion,
  editable,
  onPick,
  onCancel,
}: {
  platform: Platform;
  asset: Asset | undefined;
  progress: number | undefined;
  error: string | undefined;
  hasVersion: boolean;
  editable: boolean;
  onPick: (f: File) => void;
  onCancel: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <li className="asset-row">
      <div className="asset-name">
        <span className="mono">{platform}</span>{" "}
        <StatusMark tone={asset ? "ok" : "off"}>{asset ? "已上传" : "未上传"}</StatusMark>
      </div>
      <div className="asset-detail">
        {progress !== undefined ? (
          <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}>
            <div className="progress-fill" style={{ width: `${progress}%` }} />
            <span>上传中 {progress}%</span>
          </div>
        ) : asset ? (
          <>
            <span>{assetName(asset)}</span> <span className="num">{fmtReleaseBytes(asset.size)}</span>{" "}
            {asset.sha256 && <Copyable value={asset.sha256} mono>{`SHA-256 ${asset.sha256.slice(0, 12)}`}</Copyable>}
          </>
        ) : (
          <span className="muted-line">该平台的客户端不会收到本次更新</span>
        )}
        {error && <p className="step-error">■ {error}</p>}
      </div>
      <div className="asset-ops">
        {progress !== undefined ? (
          <button type="button" className="btn" onClick={onCancel}>
            取消 {progress}%
          </button>
        ) : (
          editable && (
            <>
              <button type="button" className="btn" disabled={!hasVersion} onClick={() => input.current?.click()}>
                {asset ? "重新上传" : "上传 ZIP"}
              </button>
              {!hasVersion && <span className="muted-line">先填写版本号</span>}
            </>
          )
        )}
        <input
          ref={input}
          type="file"
          accept=".zip,application/zip"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) onPick(f);
          }}
        />
      </div>
    </li>
  );
}

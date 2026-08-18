import { ChangeEvent, FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { rpc } from "../api";
import { useAuth } from "../auth";
import ConfirmDialog from "../components/ConfirmDialog";
import Modal from "../components/Modal";
import { IconPlus, IconRefresh, IconStop, IconUpload } from "../icons";

const PLATFORMS = ["win32-x64", "darwin-arm64", "darwin-x64"] as const;
type Platform = (typeof PLATFORMS)[number];

type Asset = {
  platform?: string;
  file?: string;
  filename?: string;
  name?: string;
  size?: number;
  sha256?: string;
  [key: string]: unknown;
};

type LocalizedContent = {
  topics?: Array<{ id?: string; title?: string; text?: string }>;
};

type Release = {
  version: string;
  date: string;
  status: "draft" | "published" | "withdrawn";
  assets: Partial<Record<Platform, Asset>>;
  contentByLocale: Record<string, LocalizedContent>;
};

type UploadState = { progress: number; error?: string };
type ConfirmAction = { kind: "publish" | "withdraw"; version: string } | null;

function releaseFrom(value: unknown): Release | null {
  if (!value || typeof value !== "object") return null;
  const body = value as Record<string, unknown>;
  const candidate = (body.release && typeof body.release === "object" ? body.release : body) as Release;
  return typeof candidate.version === "string" ? candidate : null;
}

function releaseList(value: unknown): { items: Release[]; currentVersion: string | null } {
  if (!value || typeof value !== "object") return { items: [], currentVersion: null };
  const body = value as Record<string, unknown>;
  return {
    items: Array.isArray(body.items)
      ? body.items.map(releaseFrom).filter((item): item is Release => Boolean(item))
      : [],
    currentVersion: typeof body.current_version === "string" ? body.current_version : null,
  };
}

function assetsFrom(value: Release["assets"]): Partial<Record<Platform, Asset>> {
  return value ?? {};
}

function noticeText(release: Release, locale: "zh-CN" | "en"): string {
  return (release.contentByLocale[locale]?.topics ?? [])
    .map((topic) => topic.text || "")
    .filter(Boolean)
    .join("\n\n");
}

function formatBytes(value?: number): string {
  if (!Number.isFinite(value)) return "-";
  const size = Number(value);
  if (size < 1024) return `${size} B`;
  if (size < 1024 ** 2) return `${(size / 1024).toFixed(1)} KB`;
  if (size < 1024 ** 3) return `${(size / 1024 ** 2).toFixed(1)} MB`;
  return `${(size / 1024 ** 3).toFixed(2)} GB`;
}

function statusOf(release: Release): { label: string; className: string } {
  if (release.status === "withdrawn") return { label: "已撤回", className: "neutral" };
  if (release.status === "published") return { label: "已发布", className: "ok" };
  return { label: "草稿", className: "warn" };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default function ClientReleasesPage() {
  const { token } = useAuth();
  const [rows, setRows] = useState<Release[]>([]);
  const [currentVersion, setCurrentVersion] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const [notice, setNotice] = useState("");
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingVersion, setEditingVersion] = useState<string | null>(null);
  const [version, setVersion] = useState("");
  const [date, setDate] = useState("");
  const [zhNotice, setZhNotice] = useState("");
  const [enNotice, setEnNotice] = useState("");
  const [assets, setAssets] = useState<Partial<Record<Platform, Asset>>>({});
  const [uploads, setUploads] = useState<Partial<Record<Platform, UploadState>>>({});
  const [saving, setSaving] = useState(false);
  const [confirmAction, setConfirmAction] = useState<ConfirmAction>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const requests = useRef<Partial<Record<Platform, XMLHttpRequest>>>({});

  const abortUploads = useCallback(() => {
    Object.values(requests.current).forEach((request) => request?.abort());
    requests.current = {};
  }, []);

  const load = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    setErr("");
    try {
      const result = releaseList(await rpc(token, "admin_client_release_list"));
      setRows(result.items);
      setCurrentVersion(result.currentVersion);
    } catch (error) {
      setErr(errorMessage(error));
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => abortUploads, [abortUploads]);

  const openNew = () => {
    abortUploads();
    setEditingVersion(null);
    setVersion("");
    setDate(new Date().toISOString().slice(0, 10));
    setZhNotice("");
    setEnNotice("");
    setAssets({});
    setUploads({});
    setErr("");
    setEditorOpen(true);
  };

  const openExisting = async (release: Release) => {
    if (!token) return;
    abortUploads();
    setErr("");
    try {
      const detail =
        releaseFrom(await rpc(token, "admin_client_release_get", { version: release.version })) ??
        release;
      setEditingVersion(detail.version);
      setVersion(detail.version);
      setDate(detail.date);
      setZhNotice(noticeText(detail, "zh-CN"));
      setEnNotice(noticeText(detail, "en"));
      setAssets(assetsFrom(detail.assets));
      setUploads({});
      setEditorOpen(true);
    } catch (error) {
      setErr(errorMessage(error));
    }
  };

  const closeEditor = () => {
    if (saving) return;
    abortUploads();
    setEditorOpen(false);
  };

  const upload = (platform: Platform, event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !token || !version.trim()) return;
    if (!file.name.toLowerCase().endsWith(".zip")) {
      setUploads((current) => ({
        ...current,
        [platform]: { progress: 0, error: "仅支持 ZIP 文件" },
      }));
      return;
    }

    requests.current[platform]?.abort();
    const request = new XMLHttpRequest();
    const form = new FormData();
    form.append("version", version.trim());
    form.append("platform", platform);
    form.append("file", file);
    requests.current[platform] = request;
    setUploads((current) => ({ ...current, [platform]: { progress: 0 } }));

    request.open("POST", "/admin/client-releases/assets");
    request.setRequestHeader("Authorization", `Bearer ${token}`);
    request.upload.onprogress = (progress) => {
      if (!progress.lengthComputable) return;
      setUploads((current) => ({
        ...current,
        [platform]: { progress: Math.round((progress.loaded / progress.total) * 100) },
      }));
    };
    request.onload = () => {
      delete requests.current[platform];
      let body: any = {};
      try {
        body = JSON.parse(request.responseText || "{}");
      } catch {
        body = {};
      }
      if (request.status < 200 || request.status >= 300) {
        const message =
          body?.detail?.error || body?.detail || body?.error || request.statusText || "上传失败";
        setUploads((current) => ({
          ...current,
          [platform]: { progress: 0, error: String(message) },
        }));
        return;
      }
      const asset = (body?.result?.asset ?? body?.asset ?? body?.result ?? body) as Asset;
      setAssets((current) => ({ ...current, [platform]: { ...asset, platform } }));
      setUploads((current) => ({ ...current, [platform]: { progress: 100 } }));
    };
    request.onerror = () => {
      delete requests.current[platform];
      setUploads((current) => ({
        ...current,
        [platform]: { progress: 0, error: "网络错误，上传失败" },
      }));
    };
    request.onabort = () => {
      delete requests.current[platform];
      setUploads((current) => ({
        ...current,
        [platform]: { progress: 0, error: "已取消上传" },
      }));
    };
    request.send(form);
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!token) return;
    setSaving(true);
    setErr("");
    try {
      await rpc(token, "admin_client_release_save", {
        version: version.trim(),
        date,
        assets,
        contentByLocale: {
          "zh-CN": {
            topics: [{ id: "release-notes", title: "更新内容", text: zhNotice.trim() }],
          },
          en: {
            topics: [{ id: "release-notes", title: "What's new", text: enNotice.trim() }],
          },
        },
      });
      setEditorOpen(false);
      setNotice(`版本 ${version.trim()} 已保存`);
      await load();
    } catch (error) {
      setErr(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const runAction = async () => {
    if (!token || !confirmAction) return;
    setActionBusy(true);
    setErr("");
    try {
      const method =
        confirmAction.kind === "publish"
          ? "admin_client_release_publish"
          : "admin_client_release_withdraw";
      await rpc(token, method, { version: confirmAction.version });
      setNotice(
        `版本 ${confirmAction.version} ${confirmAction.kind === "publish" ? "已发布" : "已撤回"}`
      );
      setConfirmAction(null);
      await load();
    } catch (error) {
      setErr(errorMessage(error));
    } finally {
      setActionBusy(false);
    }
  };

  const uploading = Object.values(requests.current).some(Boolean);

  return (
    <div className="client-releases-page">
      <div className="page-head">
        <div>
          <h1 className="page-title">客户端版本</h1>
          <p className="page-desc">管理 Windows 与 macOS 客户端安装包、双语公告和发布状态。</p>
        </div>
        <div className="row">
          <button className="secondary" onClick={() => void load()} disabled={loading}>
            <IconRefresh />
            {loading ? "加载中…" : "刷新"}
          </button>
          <button onClick={openNew}>
            <IconPlus />
            新建版本
          </button>
        </div>
      </div>
      {err && <p className="err">{err}</p>}
      {notice && <p className="ok">{notice}</p>}

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>版本</th>
              <th>发布日期</th>
              <th>状态</th>
              <th>平台包</th>
              <th>分发</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((release) => {
              const status = statusOf(release);
              const releaseAssets = assetsFrom(release.assets);
              return (
                <tr key={release.version}>
                  <td className="mono">
                    {release.status === "published" ? (
                      <strong>{release.version}</strong>
                    ) : (
                      <button className="release-link" onClick={() => void openExisting(release)}>
                        {release.version}
                      </button>
                    )}
                  </td>
                  <td>{release.date}</td>
                  <td>
                    <span className={`badge ${status.className}`}>{status.label}</span>
                  </td>
                  <td className="muted">
                    {PLATFORMS.filter((platform) => releaseAssets[platform]).join("、") || "-"}
                  </td>
                  <td className="muted">
                    {currentVersion === release.version ? "当前版本" : "-"}
                  </td>
                  <td>
                    <div className="row release-actions">
                      {release.status !== "published" && (
                        <button className="secondary sm" onClick={() => void openExisting(release)}>
                          编辑
                        </button>
                      )}
                      {currentVersion === release.version ? (
                        <button
                          className="danger sm"
                          onClick={() => setConfirmAction({ kind: "withdraw", version: release.version })}
                        >
                          撤回
                        </button>
                      ) : status.label === "已发布" ? (
                        <span className="faint">历史版本</span>
                      ) : (
                        <button
                          className="sm"
                          onClick={() => setConfirmAction({ kind: "publish", version: release.version })}
                        >
                          发布
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
            {!rows.length && !loading && (
              <tr>
                <td colSpan={6}>
                  <div className="empty">暂无客户端版本。</div>
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <Modal
        open={editorOpen}
        title={editingVersion ? `版本 ${editingVersion}` : "新建客户端版本"}
        onClose={closeEditor}
        footer={
          <>
            <button type="button" className="secondary" onClick={closeEditor} disabled={saving}>
              取消
            </button>
            <button
              type="submit"
              form="client-release-form"
              disabled={saving || uploading || !version.trim() || !date}
            >
              {saving ? "保存中…" : "保存草稿"}
            </button>
          </>
        }
      >
        <form id="client-release-form" className="release-form" onSubmit={save}>
          <div className="form-section">
            <div className="release-form-grid">
              <label>
                版本
                <input
                  value={version}
                  onChange={(event) => setVersion(event.target.value)}
                  placeholder="1.2.3"
                  required
                  disabled={Boolean(editingVersion)}
                />
              </label>
              <label>
                发布日期
                <input type="date" value={date} onChange={(event) => setDate(event.target.value)} required />
              </label>
            </div>
          </div>
          <div className="form-section">
            <div className="form-section-title">平台安装包</div>
            <div className="release-assets">
              {PLATFORMS.map((platform) => {
                const asset = assets[platform];
                const uploadState = uploads[platform];
                const request = requests.current[platform];
                return (
                  <div className="release-asset" key={platform}>
                    <div className="release-asset-main">
                      <strong>{platform}</strong>
                      {asset ? (
                        <span className="muted">
                          {String(asset.filename || asset.file || asset.name || "ZIP")} · {formatBytes(asset.size)}
                        </span>
                      ) : (
                        <span className="faint">未上传</span>
                      )}
                      {asset?.sha256 && <code title={asset.sha256}>{asset.sha256}</code>}
                    </div>
                    <div className="release-upload-control">
                      {request ? (
                        <button type="button" className="secondary sm" onClick={() => request.abort()}>
                          <IconStop />
                          取消 {uploadState?.progress ?? 0}%
                        </button>
                      ) : (
                        <label className={`btn secondary sm file-button ${!version.trim() ? "disabled" : ""}`}>
                          <IconUpload />
                          {asset ? "重新上传" : "上传 ZIP"}
                          <input
                            type="file"
                            accept=".zip,application/zip"
                            disabled={!version.trim()}
                            onChange={(event) => upload(platform, event)}
                          />
                        </label>
                      )}
                    </div>
                    {request && <progress value={uploadState?.progress ?? 0} max={100} />}
                    {uploadState?.error && (
                      <span className="err release-upload-error">{uploadState.error}</span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
          <div className="form-section">
            <div className="form-section-title">更新公告</div>
            <div className="release-notices">
              <label>
                中文公告
                <textarea
                  value={zhNotice}
                  onChange={(event) => setZhNotice(event.target.value)}
                  rows={7}
                  placeholder="本版本的主要更新内容"
                  required
                />
              </label>
              <label>
                English announcement
                <textarea
                  value={enNotice}
                  onChange={(event) => setEnNotice(event.target.value)}
                  rows={7}
                  placeholder="What's new in this release"
                  required
                />
              </label>
            </div>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={Boolean(confirmAction)}
        title={confirmAction?.kind === "publish" ? "发布客户端版本" : "撤回客户端版本"}
        body={
          confirmAction?.kind === "publish"
            ? `发布 ${confirmAction.version} 后，符合平台的客户端将可检测并下载该版本。`
            : `撤回 ${confirmAction?.version} 后将停止继续分发，已安装客户端不会降级。`
        }
        confirmLabel={confirmAction?.kind === "publish" ? "确认发布" : "确认撤回"}
        danger={confirmAction?.kind === "withdraw"}
        busy={actionBusy}
        onConfirm={() => void runAction()}
        onCancel={() => setConfirmAction(null)}
      />
    </div>
  );
}

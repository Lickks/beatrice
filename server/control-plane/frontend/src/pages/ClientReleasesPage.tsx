import { ChangeEvent, FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { rpc } from "../api";
import { useAuth } from "../auth";
import ConfirmDialog from "../components/ConfirmDialog";
import Modal from "../components/Modal";
import { IconDownload, IconPlus, IconRefresh, IconStop, IconUpload, IconX } from "../icons";
import {
  parseReleaseNoticeJson,
  releaseNoticeJson,
  releaseNoticeTemplate,
  RELEASE_NOTICE_CATEGORIES,
  type ReleaseNoticeCategory,
  type ReleaseNoticeLocalizedContent,
} from "../releaseNoticeJson";

const PLATFORMS = ["win32-x64", "win32-arm64", "darwin-arm64", "darwin-x64"] as const;
const NOTICE_LOCALES = ["zh-CN", "en"] as const;
type Platform = (typeof PLATFORMS)[number];
type NoticeLocale = (typeof NOTICE_LOCALES)[number];

/** Editor-facing labels for the three categories. */
const CATEGORY_LABELS: Record<ReleaseNoticeCategory, string> = {
  feature: "新功能",
  improvement: "改进",
  fix: "问题修复",
};

/** Display order of the three preview sections. */
const CATEGORY_ORDER = RELEASE_NOTICE_CATEGORIES;

type Asset = {
  platform?: string;
  file?: string;
  filename?: string;
  name?: string;
  size?: number;
  sha256?: string;
  [key: string]: unknown;
};

type NoticeTopic = {
  id?: string;
  emoji?: string;
  title: string;
  text?: string;
  category?: ReleaseNoticeCategory;
  contributors?: string[];
};

type LocalizedContent = {
  intro?: string;
  topics?: NoticeTopic[];
  [key: string]: unknown;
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

const LOCALE_LABELS: Record<NoticeLocale, string> = {
  "zh-CN": "简体中文",
  en: "English",
};

function emptyTopic(index = 0): NoticeTopic {
  return { id: `topic-${index + 1}`, title: "", category: "feature", contributors: [] };
}

function emptyLocalizedContent(): LocalizedContent {
  return { intro: "", topics: [emptyTopic()] };
}

function editableContent(content?: LocalizedContent): LocalizedContent {
  const topics = Array.isArray(content?.topics)
    ? content.topics.map((topic, index) => ({
        ...topic,
        id: topic.id || `topic-${index + 1}`,
        emoji: topic.emoji || "",
        title: topic.title || "",
        text: topic.text || "",
        category: topic.category || "feature",
        contributors: Array.isArray(topic.contributors) ? topic.contributors : [],
      }))
    : [];
  return {
    ...content,
    intro: typeof content?.intro === "string" ? content.intro : "",
    topics: topics.length ? topics : [emptyTopic()],
  };
}

/** A topic is renderable with a title alone; the body is optional. */
function renderableTopics(content?: LocalizedContent): NoticeTopic[] {
  return (content?.topics ?? []).filter((topic) => topic.title.trim());
}

function serializeContent(content: LocalizedContent): ReleaseNoticeLocalizedContent {
  return {
    intro: content.intro?.trim() || undefined,
    topics: (content.topics ?? []).map((topic, index) => ({
      id: topic.id || `topic-${index + 1}`,
      emoji: topic.emoji?.trim() || undefined,
      title: topic.title.trim(),
      text: topic.text?.trim() || undefined,
      category: topic.category,
      contributors: topic.contributors?.map((name) => name.trim()).filter(Boolean) || undefined,
    })),
  };
}

function canExportNotice(content: Record<NoticeLocale, LocalizedContent>): boolean {
  return NOTICE_LOCALES.every((locale) => {
    const topics = content[locale].topics ?? [];
    return topics.length > 0 && topics.every((topic) => topic.title.trim());
  });
}

function downloadJson(filename: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: "application/json;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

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

function ReleaseNoticePreview({
  version,
  date,
  content,
}: {
  version: string;
  date: string;
  content: LocalizedContent;
}) {
  const topics = renderableTopics(content);
  const categorized = topics.length > 0 && topics.every((topic) => topic.category);
  return (
    <div className="release-preview-shell">
      <div className="release-preview-title">更新公告</div>
      <div className="release-preview-content">
        <div className="release-preview-meta">
          <span className="release-preview-version">v{version.trim() || "0.0.0"}</span>
          <span>{date || "发布日期"}</span>
        </div>
        {content.intro?.trim() && <p className="release-preview-intro">{content.intro.trim()}</p>}
        {categorized
          ? CATEGORY_ORDER.map((category) => {
              const group = topics.filter((topic) => topic.category === category);
              if (!group.length) return null;
              return (
                <div key={category} className="release-preview-group">
                  <div className="release-preview-group-title">{CATEGORY_LABELS[category]}</div>
                  {group.map((topic, index) => (
                    <section className="release-preview-topic" key={topic.id || index}>
                      <div className="release-preview-topic-head">
                        {topic.emoji?.trim() && <span>{topic.emoji.trim()}</span>}
                        <strong>{topic.title.trim()}</strong>
                        {Boolean(topic.contributors?.length) && (
                          <span className="release-preview-contributors">
                            {topic.contributors?.filter(Boolean).join(" · ")}
                          </span>
                        )}
                      </div>
                      {topic.text?.trim() && <p>{topic.text.trim()}</p>}
                    </section>
                  ))}
                </div>
              );
            })
          : topics.map((topic, index) => (
              <section className="release-preview-topic" key={topic.id || index}>
                <div className="release-preview-topic-head">
                  {topic.emoji?.trim() && <span>{topic.emoji.trim()}</span>}
                  <strong>{topic.title.trim()}</strong>
                  {Boolean(topic.contributors?.length) && (
                    <span className="release-preview-contributors">
                      {topic.contributors?.filter(Boolean).join(" · ")}
                    </span>
                  )}
                </div>
                {topic.text?.trim() && <p>{topic.text.trim()}</p>}
              </section>
            ))}
        {!topics.length && <div className="release-preview-empty">填写主题标题后可预览。</div>}
      </div>
    </div>
  );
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
  const [activeLocale, setActiveLocale] = useState<NoticeLocale>("zh-CN");
  const [noticeContent, setNoticeContent] = useState<Record<NoticeLocale, LocalizedContent>>({
    "zh-CN": emptyLocalizedContent(),
    en: emptyLocalizedContent(),
  });
  const [noticeImportMessage, setNoticeImportMessage] = useState("");
  const [noticeImportError, setNoticeImportError] = useState("");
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
    setActiveLocale("zh-CN");
    setNoticeContent({ "zh-CN": emptyLocalizedContent(), en: emptyLocalizedContent() });
    setNoticeImportMessage("");
    setNoticeImportError("");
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
      setActiveLocale("zh-CN");
      setNoticeContent({
        "zh-CN": editableContent(detail.contentByLocale["zh-CN"]),
        en: editableContent(detail.contentByLocale.en),
      });
      setNoticeImportMessage("");
      setNoticeImportError("");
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

  const updateLocalizedContent = (
    locale: NoticeLocale,
    update: (content: LocalizedContent) => LocalizedContent
  ) => {
    setNoticeContent((current) => ({ ...current, [locale]: update(current[locale]) }));
  };

  const updateTopic = (locale: NoticeLocale, index: number, patch: Partial<NoticeTopic>) => {
    updateLocalizedContent(locale, (content) => ({
      ...content,
      topics: (content.topics ?? []).map((topic, topicIndex) =>
        topicIndex === index ? { ...topic, ...patch } : topic
      ),
    }));
  };

  const addTopic = (locale: NoticeLocale) => {
    updateLocalizedContent(locale, (content) => ({
      ...content,
      topics: [...(content.topics ?? []), emptyTopic(content.topics?.length ?? 0)],
    }));
  };

  const removeTopic = (locale: NoticeLocale, index: number) => {
    updateLocalizedContent(locale, (content) => {
      const topics = (content.topics ?? []).filter((_, topicIndex) => topicIndex !== index);
      return { ...content, topics: topics.length ? topics : [emptyTopic()] };
    });
  };

  const downloadTemplate = () => {
    downloadJson("beatrice-release-notice-template.json", releaseNoticeJson(releaseNoticeTemplate().contentByLocale));
  };

  const exportNotice = () => {
    downloadJson(
      `beatrice-release-notice-${version.trim() || "draft"}.json`,
      releaseNoticeJson({
        "zh-CN": serializeContent(noticeContent["zh-CN"]),
        en: serializeContent(noticeContent.en),
      })
    );
  };

  const importNotice = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setNoticeImportError("");
    setNoticeImportMessage("");
    if (!file.name.toLowerCase().endsWith(".json")) {
      setNoticeImportError("导入失败：请选择 JSON 文件");
      return;
    }
    if (file.size > 1024 * 1024) {
      setNoticeImportError("导入失败：JSON 文件不能超过 1 MB");
      return;
    }
    try {
      const document = parseReleaseNoticeJson(await file.text());
      setNoticeContent({
        "zh-CN": editableContent(document.contentByLocale["zh-CN"]),
        en: editableContent(document.contentByLocale.en),
      });
      setActiveLocale("zh-CN");
      setNoticeImportMessage(
        `已导入 ${document.contentByLocale["zh-CN"].topics.length} 个中文主题和 ${document.contentByLocale.en.topics.length} 个英文主题，请确认预览后保存草稿。`
      );
    } catch (error) {
      setNoticeImportError(`导入失败：${errorMessage(error)}`);
    }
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
          "zh-CN": serializeContent(noticeContent["zh-CN"]),
          en: serializeContent(noticeContent.en),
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
  const activeContent = noticeContent[activeLocale];

  return (
    <div className="client-releases-page">
      <div className="page-head">
        <div>
          <h1 className="page-title">发版</h1>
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
                  <div className="empty">暂无发版记录。</div>
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <Modal
        open={editorOpen}
        title={editingVersion ? `版本 ${editingVersion}` : "新建发版"}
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
          <div className="form-section release-notice-section">
            <div className="release-notice-head">
              <div>
                <div className="form-section-title">更新公告</div>
                <div className="release-notice-subtitle">JSON 导入仅替换公告内容，不修改版本、日期和安装包。</div>
              </div>
              <div className="release-notice-tools">
                <button type="button" className="secondary sm" onClick={downloadTemplate}>
                  <IconDownload />
                  下载 JSON 模板
                </button>
                <label className="btn secondary sm file-button">
                  <IconUpload />
                  导入 JSON
                  <input type="file" accept=".json,application/json" onChange={(event) => void importNotice(event)} />
                </label>
                <button
                  type="button"
                  className="secondary sm"
                  onClick={exportNotice}
                  disabled={!canExportNotice(noticeContent)}
                  title={!canExportNotice(noticeContent) ? "中英文主题填写完整后可导出" : undefined}
                >
                  <IconDownload />
                  导出当前公告
                </button>
              </div>
            </div>
            {noticeImportMessage && <p className="ok release-notice-feedback">{noticeImportMessage}</p>}
            {noticeImportError && <p className="err release-notice-feedback">{noticeImportError}</p>}
            <div className="release-notice-tabs" role="tablist" aria-label="公告语言">
              {NOTICE_LOCALES.map((locale) => (
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeLocale === locale}
                  className={activeLocale === locale ? "active" : ""}
                  onClick={() => setActiveLocale(locale)}
                  key={locale}
                >
                  {LOCALE_LABELS[locale]}
                  <span>{renderableTopics(noticeContent[locale]).length}</span>
                </button>
              ))}
            </div>
            <div className="release-notice-workspace">
              <div className="release-notice-editor">
                <label>
                  版本导语 <span className="faint">可选</span>
                  <textarea
                    value={activeContent.intro || ""}
                    onChange={(event) =>
                      updateLocalizedContent(activeLocale, (content) => ({
                        ...content,
                        intro: event.target.value,
                      }))
                    }
                    rows={3}
                    placeholder={
                      activeLocale === "zh-CN"
                        ? "概括本次更新最重要的变化"
                        : "Summarize the most important changes"
                    }
                  />
                </label>
                <div className="release-topic-list">
                  {(activeContent.topics ?? []).map((topic, index) => (
                    <fieldset className="release-topic-editor" key={topic.id || index}>
                      <legend>主题 {index + 1}</legend>
                      <button
                        type="button"
                        className="icon-btn release-topic-remove"
                        aria-label={`删除主题 ${index + 1}`}
                        title="删除主题"
                        onClick={() => removeTopic(activeLocale, index)}
                      >
                        <IconX />
                      </button>
                      <div className="release-topic-title-row">
                        <label>
                          分类
                          <select
                            value={topic.category || "feature"}
                            onChange={(event) =>
                              updateTopic(activeLocale, index, {
                                category: event.target.value as ReleaseNoticeCategory,
                              })
                            }
                          >
                            {CATEGORY_ORDER.map((category) => (
                              <option key={category} value={category}>
                                {CATEGORY_LABELS[category]}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="release-topic-emoji">
                          图标
                          <input
                            value={topic.emoji || ""}
                            onChange={(event) =>
                              updateTopic(activeLocale, index, { emoji: event.target.value })
                            }
                            placeholder="✨"
                            maxLength={8}
                          />
                        </label>
                        <label>
                          标题
                          <input
                            value={topic.title}
                            onChange={(event) =>
                              updateTopic(activeLocale, index, { title: event.target.value })
                            }
                            placeholder={activeLocale === "zh-CN" ? "用户能感知的变化" : "User-facing change"}
                          />
                        </label>
                      </div>
                      <label>
                        正文 <span className="faint">可选</span>
                        <textarea
                          value={topic.text ?? ""}
                          onChange={(event) =>
                            updateTopic(activeLocale, index, { text: event.target.value })
                          }
                          rows={3}
                          placeholder={
                            activeLocale === "zh-CN"
                              ? "需要展开说明时再填；只写标题也发布得出去。"
                              : "Optional — leave blank for a single-line entry."
                          }
                        />
                      </label>
                      <label>
                        贡献者 <span className="faint">可选，用逗号分隔</span>
                        <input
                          value={(topic.contributors ?? []).join(", ")}
                          onChange={(event) =>
                            updateTopic(activeLocale, index, {
                              contributors: event.target.value.split(/[,，]/).map((name) => name.trim()),
                            })
                          }
                          placeholder="Marcus, Cindy"
                        />
                      </label>
                    </fieldset>
                  ))}
                </div>
                <button
                  type="button"
                  className="secondary release-add-topic"
                  onClick={() => addTopic(activeLocale)}
                >
                  <IconPlus />
                  添加主题
                </button>
                <p className="release-notice-hint">
                  按「新功能 / 改进 / 问题修复」分类，每个主题写一项用户能感知的变化；正文可选，只写标题即可。
                </p>
              </div>
              <div className="release-notice-preview" aria-label={`${LOCALE_LABELS[activeLocale]}公告预览`}>
                <div className="release-preview-label">客户端预览 · {LOCALE_LABELS[activeLocale]}</div>
                <ReleaseNoticePreview version={version} date={date} content={activeContent} />
              </div>
            </div>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={Boolean(confirmAction)}
        title={confirmAction?.kind === "publish" ? "发布版本" : "撤回版本"}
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

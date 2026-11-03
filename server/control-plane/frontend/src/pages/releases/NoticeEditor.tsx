// 更新公告编辑：两种语言各一组主题；编辑 / 预览同一份数据；JSON 导入导出与模板。
import { useRef, useState, type ChangeEvent } from "react";
import { Segmented, useToast } from "../../ui";
import { parseReleaseNoticeJson, releaseNoticeJson, releaseNoticeTemplate } from "../../releaseNoticeJson";
import {
  contentFromDraft,
  draftFromContent,
  emptyTopic,
  isNoticeComplete,
  parseContributors,
  type Notice,
  type NoticeDraft,
} from "./noticeDraft";

import { CATEGORY_LABEL, CATEGORY_ORDER, LOCALES, saveText, type Category, type Locale } from "./releaseUtil";

const PLACEHOLDER: Record<Locale, { intro: string; title: string }> = {
  "zh-CN": { intro: "概括本次更新最重要的变化", title: "用户能感知的变化" },
  en: { intro: "Summarize the most important changes", title: "User-facing change" },
};

export function NoticeEditor({
  notice,
  readOnly,
  version,
  date,
  onChange,
  guard,
}: {
  notice: Notice;
  readOnly: boolean;
  version: string;
  date: string;
  onChange: (next: Notice) => void;
  /** 会覆盖未保存编辑的动作先过这里（有未保存修改时由调用方先确认） */
  guard: (run: () => void) => void;
}) {
  const toast = useToast();
  const [locale, setLocale] = useState<Locale>("zh-CN");
  const [mode, setMode] = useState<"edit" | "preview">("edit");
  const fileRef = useRef<HTMLInputElement>(null);
  const cur = notice[locale];
  const setCur = (d: NoticeDraft) => onChange({ ...notice, [locale]: d });
  const setTopic = (key: number, patch: Partial<NoticeDraft["topics"][number]>) =>
    setCur({ ...cur, topics: cur.topics.map((t) => (t.key === key ? { ...t, ...patch } : t)) });
  const validCount = (d: NoticeDraft) => d.topics.filter((t) => t.title.trim()).length;
  const exportable = LOCALES.every((l) => isNoticeComplete(notice[l.key]));

  const addTopic = () => {
    const next = Math.max(0, ...cur.topics.map((t) => t.key)) + 1;
    setCur({ ...cur, topics: [...cur.topics, emptyTopic(next)] });
  };
  const removeTopic = (key: number) => {
    const rest = cur.topics.filter((t) => t.key !== key);
    // 删到最后一个时保留一个空主题
    setCur({ ...cur, topics: rest.length ? rest : [emptyTopic(Math.max(0, key) + 1)] });
  };

  const exportJson = () => {
    const text = releaseNoticeJson({
      "zh-CN": contentFromDraft(notice["zh-CN"]),
      en: contentFromDraft(notice.en),
    });
    saveText(`beatrice-release-notice-${version.trim() || "draft"}.json`, text);
  };
  const downloadTemplate = () => {
    saveText("beatrice-release-notice-template.json", releaseNoticeJson(releaseNoticeTemplate().contentByLocale));
  };

  const onFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      if (!/\.json$/i.test(file.name)) throw new Error("只接受 .json 文件");
      if (file.size > 1024 * 1024) throw new Error("文件不能超过 1 MB");
      const doc = parseReleaseNoticeJson(await file.text());
      const zh = doc.contentByLocale["zh-CN"];
      const en = doc.contentByLocale.en;
      guard(() => {
        onChange({ "zh-CN": draftFromContent(zh), en: draftFromContent(en) });
        setLocale("zh-CN");
        toast({
          text: `已导入 ${zh.topics.length} 个中文主题和 ${en.topics.length} 个英文主题，请确认预览后保存草稿。`,
        });
      });
    } catch (err) {
      toast({ text: `导入失败：${(err as Error).message}`, tone: "error" });
    }
  };

  const groups = CATEGORY_ORDER.map((c) => ({
    c,
    items: cur.topics.filter((t) => t.title.trim() && t.category === c),
  })).filter((g) => g.items.length);

  return (
    <div className="notice">
      <div className="notice-top">
        <Segmented<Locale>
          label="公告语言"
          value={locale}
          options={LOCALES.map((l) => ({ value: l.key, label: `${l.label} · ${validCount(notice[l.key])} 个主题` }))}
          onChange={setLocale}
        />
        <Segmented<"edit" | "preview">
          label="查看方式"
          value={mode}
          options={[
            { value: "edit", label: "编辑" },
            { value: "preview", label: "预览" },
          ]}
          onChange={setMode}
        />
      </div>

      {mode === "edit" ? (
        <>
          <label className="field">
            <span>版本导语（可选）</span>
            <textarea
              className="notice-intro"
              rows={2}
              placeholder={PLACEHOLDER[locale].intro}
              value={cur.intro}
              disabled={readOnly}
              onChange={(e) => setCur({ ...cur, intro: e.target.value })}
            />
          </label>
          <ol className="topic-list">
            {cur.topics.map((t) => (
              <li key={t.key} className="topic">
                <div className="topic-head">
                  <span className="topic-no">{t.key}</span>
                  <select
                    aria-label={`主题 ${t.key} 分类`}
                    value={t.category}
                    disabled={readOnly}
                    onChange={(e) => setTopic(t.key, { category: e.target.value as Category })}
                  >
                    {CATEGORY_ORDER.map((c) => (
                      <option key={c} value={c}>
                        {CATEGORY_LABEL[c]}
                      </option>
                    ))}
                  </select>
                  {!readOnly && (
                    <button type="button" className="btn btn-ghost" onClick={() => removeTopic(t.key)}>
                      删除主题
                    </button>
                  )}
                </div>
                <input
                  className="input"
                  aria-label={`主题 ${t.key} 标题`}
                  placeholder={PLACEHOLDER[locale].title}
                  value={t.title}
                  disabled={readOnly}
                  onChange={(e) => setTopic(t.key, { title: e.target.value })}
                />
                <input
                  className="input"
                  aria-label={`主题 ${t.key} 贡献者`}
                  placeholder="Marcus, Cindy"
                  value={t.contributors}
                  disabled={readOnly}
                  onChange={(e) => setTopic(t.key, { contributors: e.target.value })}
                />
              </li>
            ))}
          </ol>
          {!readOnly && (
            <button type="button" className="btn" onClick={addTopic}>
              添加主题
            </button>
          )}
        </>
      ) : (
        <div className="notice-preview" aria-label="客户端预览">
          <p className="muted-line">客户端预览 · 简体中文 / English</p>
          <h3>更新公告</h3>
          <p className="notice-ver">
            v{version.trim() || "0.0.0"} · {date || "发布日期"}
          </p>
          {cur.intro.trim() && <p className="notice-intro-view">{cur.intro}</p>}
          {groups.length === 0 ? (
            <p className="muted-line">填写主题标题后可预览。</p>
          ) : (
            groups.map((g) => (
              <section key={g.c}>
                <h4>{CATEGORY_LABEL[g.c]}</h4>
                <ul>
                  {g.items.map((t) => {
                    const names = parseContributors(t.contributors);
                    return (
                      <li key={t.key}>
                        {t.emoji ? `${t.emoji} ` : ""}
                        {t.title.trim()}
                        {names.length > 0 && <span className="muted-line"> · {names.join(" · ")}</span>}
                        {t.text && <div className="muted-line">{t.text}</div>}
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))
          )}
        </div>
      )}

      <div className="notice-tools">
        {!readOnly && (
          <button type="button" className="btn" onClick={() => fileRef.current?.click()}>
            导入 JSON
          </button>
        )}
        <button
          type="button"
          className="btn"
          disabled={!exportable}
          onClick={exportJson}
        >
          导出 JSON
        </button>
        <button type="button" className="btn btn-ghost" onClick={downloadTemplate}>
          下载 JSON 模板
        </button>
        {!exportable && <span className="muted-line">中英文主题填写完整后可导出</span>}
        <input ref={fileRef} type="file" accept=".json,application/json" hidden onChange={onFile} />
      </div>
    </div>
  );
}

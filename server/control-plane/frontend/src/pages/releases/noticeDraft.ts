// 公告编辑草稿 ⇄ 公告 JSON（格式见 src/releaseNoticeJson.ts）。
import type { ReleaseNoticeLocalizedContent, ReleaseNoticeTopic } from "../../releaseNoticeJson";
import type { Category, Locale } from "./releaseUtil";

export type NoticeTopic = {
  /** 编辑器里的编号（1 起，添加时取已有最大号 + 1，不改已有主题） */
  key: number;
  id?: string;
  /** 旧版字段：保留并原样回写 */
  emoji?: string;
  text?: string;
  category: Category;
  title: string;
  /** 逗号分隔（中英文逗号都可） */
  contributors: string;
};
export type NoticeDraft = { intro: string; topics: NoticeTopic[] };
export type Notice = Record<Locale, NoticeDraft>;

/** 读回来的内容可能缺字段（旧版数据），所以按宽松类型接。 */
export type LooseContent = {
  intro?: string;
  topics?: { id?: string; emoji?: string; text?: string; title?: string; category?: string; contributors?: string[] }[];
};

export function emptyTopic(key: number): NoticeTopic {
  return { key, category: "feature", title: "", contributors: "" };
}

export function emptyDraft(): NoticeDraft {
  return { intro: "", topics: [emptyTopic(1)] };
}

/** 旧数据没有分类的主题归到「新功能」，与保存口径一致。 */
export function draftFromContent(c?: LooseContent | null): NoticeDraft {
  const topics = (c?.topics ?? []).map(
    (t, i): NoticeTopic => ({
      key: i + 1,
      id: t.id,
      emoji: t.emoji,
      text: t.text,
      category: (["feature", "improvement", "fix"] as const).includes(t.category as Category)
        ? (t.category as Category)
        : "feature",
      title: t.title ?? "",
      contributors: (t.contributors ?? []).join(", "),
    })
  );
  return { intro: c?.intro ?? "", topics: topics.length ? topics : [emptyTopic(1)] };
}

export function parseContributors(s: string): string[] {
  return [...new Set(s.split(/[,，]/).map((x) => x.trim()).filter(Boolean))];
}

/** 只保留有标题的主题（空标题是编辑占位，不下发）。 */
export function contentFromDraft(d: NoticeDraft): ReleaseNoticeLocalizedContent {
  const intro = d.intro.trim();
  const topics: ReleaseNoticeTopic[] = d.topics
    .filter((t) => t.title.trim())
    .map((t) => {
      const contributors = parseContributors(t.contributors);
      return {
        ...(t.id ? { id: t.id } : {}),
        ...(t.emoji ? { emoji: t.emoji } : {}),
        ...(t.text ? { text: t.text } : {}),
        title: t.title.trim(),
        category: t.category,
        ...(contributors.length ? { contributors } : {}),
      };
    });
  return { ...(intro ? { intro } : {}), topics };
}

/** 中英文主题都有、且每个主题都有标题（发布与导出的条件）。 */
export function isNoticeComplete(d: NoticeDraft): boolean {
  return d.topics.length > 0 && d.topics.every((t) => t.title.trim() !== "");
}

/** 用于判断「有未保存修改」的稳定快照（不含编号）。 */
export function noticeSnapshot(d: NoticeDraft): unknown {
  return {
    intro: d.intro,
    topics: d.topics.map((t) => ({
      id: t.id,
      emoji: t.emoji,
      text: t.text,
      title: t.title,
      category: t.category,
      contributors: t.contributors,
    })),
  };
}

/**
 * 评论框里的提及 chip：输入框显示 `@名字`（任务显示编号），另记一份「选过的提及」；
 * 发送 / 存草稿时再换回结构化链接 `[@名字](mention://…)`。没从候选里选过的纯文本 `@名字` 不算提及。
 */
import { MENTION_RE, mentionMarkdown, type MentionKind } from '../issues/mentions';

export interface MentionToken {
  kind: MentionKind;
  id: string;
  label: string;
}

/** 文字里有没有结构化提及（不带 g，可反复 test） */
export const MENTION_TEST_RE = new RegExp(MENTION_RE.source);

export const tokenText = (t: MentionToken) => (t.kind === 'issue' ? t.label : `@${t.label}`);

function tokenRegex(tokens: MentionToken[]): RegExp | null {
  const texts = [...new Set(tokens.map(tokenText))].sort((a, b) => b.length - a.length);
  if (!texts.length) return null;
  const alt = texts.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return new RegExp(`(?<![\\w@])(?:${alt})(?![\\w])`, 'g');
}

/** Markdown → 输入框文字 + 提及 */
export function fromMarkdown(md: string, known: MentionToken[] = []): { text: string; tokens: MentionToken[] } {
  const tokens = [...known];
  const text = md.replace(new RegExp(MENTION_RE.source, 'g'), (_all, label: string, kind: MentionKind, id: string) => {
    const token = { kind, id, label: label.replace(/^@/, '') };
    if (!tokens.some((t) => t.kind === kind && t.id === id)) tokens.push(token);
    return tokenText(token);
  });
  return { text, tokens };
}

/** 输入框文字 → Markdown */
export function toMarkdown(text: string, tokens: MentionToken[]): string {
  const re = tokenRegex(tokens);
  if (!re) return text;
  const byText = new Map(tokens.map((t) => [tokenText(t), t]));
  return text.replace(re, (m) => {
    const t = byText.get(m)!;
    return mentionMarkdown(t.kind, t.id, t.label);
  });
}

/** 切成普通文字和提及片段（给 chip 底色层用） */
export function splitMentions(text: string, tokens: MentionToken[]): { text: string; token?: MentionToken; start: number }[] {
  const re = tokenRegex(tokens);
  if (!re) return [{ text, start: 0 }];
  const byText = new Map(tokens.map((t) => [tokenText(t), t]));
  const out: { text: string; token?: MentionToken; start: number }[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index! > last) out.push({ text: text.slice(last, m.index), start: last });
    out.push({ text: m[0], token: byText.get(m[0]), start: m.index! });
    last = m.index! + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last), start: last });
  return out;
}

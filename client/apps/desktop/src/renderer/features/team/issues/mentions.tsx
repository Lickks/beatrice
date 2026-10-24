/**
 * 结构化提及：`[@名字](mention://<member|employee|squad|issue|all>/<id>)`（服务端 mentions.py 同一格式）。
 * 纯文本 `@名字` 不算提及；展示时把提及渲染成加粗的 @名字。
 */
import { memo } from 'react';

import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';

export type MentionKind = 'member' | 'employee' | 'squad' | 'issue' | 'all';

export const MENTION_RE = /\[@?(.+?)\]\(mention:\/\/(member|employee|squad|issue|all)\/([0-9A-Za-z_-]+)\)/g;

export function mentionMarkdown(kind: MentionKind, id: string, label: string): string {
  const safe = label.replace(/[[\]]/g, '');
  return kind === 'issue' ? `[${safe}](mention://issue/${id})` : `[@${safe}](mention://${kind}/${id})`;
}

export function parseMentions(content: string): { kind: MentionKind; id: string; label: string }[] {
  const seen = new Set<string>();
  const out: { kind: MentionKind; id: string; label: string }[] = [];
  for (const m of content.matchAll(MENTION_RE)) {
    const key = `${m[2]}:${m[3]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: m[2] as MentionKind, id: m[3], label: m[1] });
  }
  return out;
}

/** 渲染前把提及换成加粗文字（任务提及保留编号）。 */
export function displayMentions(content: string): string {
  return content.replace(MENTION_RE, (_all, label: string, kind: string) =>
    kind === 'issue' ? `**${label}**` : `**@${label.replace(/^@/, '')}**`,
  );
}

export function isNote(content: string): boolean {
  return /^\s*\/note(\s|$)/i.test(content);
}

/** 团队空间里的 Markdown（描述、评论）：复用聊天的 MarkdownRenderer，不开本地路径特权。 */
export const TeamMarkdown = memo(function TeamMarkdown({ content }: { content: string }) {
  return (
    <div className="min-w-0 text-sm">
      <MarkdownRenderer workingDir="" content={displayMentions(content)} allowPrivilegedLinks={false} />
    </div>
  );
});

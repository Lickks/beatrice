/**
 * 结构化提及：`[@名字](mention://<member|employee|squad|all>/<id>)`，任务 / 项目不带 @：`[ABC-12](mention://issue/<id>)`、
 * `[项目名](mention://project/<id>)`（服务端 mentions.py 同一格式）。
 * 纯文本 `@名字` 不算提及；TeamMarkdown 把提及渲染成可点的 chip（comments/MentionChip）。
 */
import { memo, useRef, type ReactNode } from 'react';

import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';

import { fenceTitle, HtmlBlock } from '../comments/HtmlBlock';
import { MentionChip } from '../comments/MentionChip';
import { useLinkHoverCard } from '../comments/MentionHoverCard';

export type MentionKind = 'member' | 'employee' | 'squad' | 'issue' | 'project' | 'autopilot' | 'all';

export const MENTION_RE = /\[@?(.+?)\]\(mention:\/\/(member|employee|squad|issue|project|autopilot|all)\/([0-9A-Za-z_-]+)\)/g;

/** 任务、项目、自动化是东西不是人，显示时不加 @ */
export const isThingMention = (kind: string) => kind === 'issue' || kind === 'project' || kind === 'autopilot';

/** 提及显示成的文字：人加 @，东西不加 */
export const mentionText = (kind: string, label: string) => (isThingMention(kind) ? label : `@${label.replace(/^@/, '')}`);

export function mentionMarkdown(kind: MentionKind, id: string, label: string): string {
  const safe = label.replace(/[[\]]/g, '');
  return isThingMention(kind) ? `[${safe}](mention://${kind}/${id})` : `[@${safe}](mention://${kind}/${id})`;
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

/** 渲染前把提及换成加粗文字（任务、项目、自动化提及不加 @）。 */
export function displayMentions(content: string): string {
  return content.replace(MENTION_RE, (_all, label: string, kind: string) => `**${mentionText(kind, label)}**`);
}

export function isNote(content: string): boolean {
  return /^\s*\/note(\s|$)/i.test(content);
}

/** 提及换成这个前缀的 https 链接（mention:// 过不了 urlTransform），再由 renderLink 画成 chip。 */
const CHIP_HREF = 'https://mention.beatrice.invalid/';
const CHIP_HREF_RE = /^https:\/\/mention\.beatrice\.invalid\/(member|employee|squad|issue|project|autopilot|all)\/([0-9A-Za-z_-]+)$/;

export function chipMentions(content: string): string {
  return content.replace(
    MENTION_RE,
    (_all, label: string, kind: string, id: string) => `[${mentionText(kind, label)}](${CHIP_HREF}${kind}/${id})`,
  );
}

function renderMentionLink(href: string, children: ReactNode): ReactNode {
  const m = CHIP_HREF_RE.exec(href);
  return m ? <MentionChip kind={m[1] as MentionKind} id={m[2]} label={nodeText(children)} /> : null;
}

function nodeText(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join('');
  return nodeText((node as { props?: { children?: ReactNode } }).props?.children);
}

/** ```html 代码块就地渲染（comments/HtmlBlock）；其余语言走默认代码块 */
function renderTeamCodeBlock(language: string, code: string, meta: string | null): ReactNode {
  return language.toLowerCase() === 'html' ? <HtmlBlock html={code} title={fenceTitle(meta)} /> : null;
}

/**
 * 团队空间里的 Markdown（描述、评论、对话）：复用聊天的 MarkdownRenderer，不开本地路径特权；```html 就地渲染（Solo 不开）；
 * 外链悬停出地址卡片（复制 / 打开）。
 */
export const TeamMarkdown = memo(function TeamMarkdown({ content }: { content: string }) {
  const box = useRef<HTMLDivElement>(null);
  const linkCard = useLinkHoverCard(box);
  return (
    <div ref={box} className="min-w-0 text-sm">
      {linkCard}
      <MarkdownRenderer
        workingDir=""
        content={chipMentions(content)}
        allowPrivilegedLinks={false}
        renderLink={renderMentionLink}
        renderCodeBlock={renderTeamCodeBlock}
      />
    </div>
  );
});

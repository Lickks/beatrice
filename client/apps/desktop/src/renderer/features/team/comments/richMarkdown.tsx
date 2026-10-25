/**
 * 任务描述编辑器（CommentEditor `lists`）的 Markdown 规则：编辑器里看到的块和详情页 TeamMarkdown 渲染出来的一一对应。
 *
 * - 读：用 marked 按 CommonMark/GFM 切块（和详情页的 remark 同一套语法），段落、列表（可嵌套）、``` 代码块、`行内代码`、
 *   提及 chip 变成编辑器节点；标题、引用、表格这些编辑器没有的块原样留成文字，保存时不丢。
 * - 写：块和块之间空一行（段落、列表、代码块各自独立，不会被并进上一个列表项或上一段；段落下面紧跟的列表只换一行，
 *   渲染一样），Shift+Enter 是 `  \n` 硬换行。
 * - 输入：空段落里再回车不再多出空段（段落之间本来就空一行，存下来也是一行）；「```」回车或「```语言 」变代码块，代码块里回车换行、末尾连按两次回车或 ↓ 出来、开头退格变回段落；
 *   `文字` 打完右边的反引号就变行内代码；已经在列表项里再打「- 」「1. 」只吞掉标记，不会多出一层「• •」。
 */
import { Extension, InputRule, Mark, markInputRule, Node, textblockTypeInputRule, type JSONContent } from '@tiptap/core';
import { exitCode } from '@tiptap/pm/commands';
import type { Fragment, Node as PMNode } from '@tiptap/pm/model';
import { TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { NodeViewContent, NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import { Check, Copy } from 'lucide-react';
import { marked, type Token, type Tokens } from 'marked';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { CHAT_CODE_CLASS, CHAT_CODE_SURFACE_CLASS, CHAT_ICON_BUTTON_CLASS } from '@/components/chat/chatChrome';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

import { MENTION_RE, mentionMarkdown } from '../issues/mentions';

const MENTION_NODE = 'teamMention';
const FULL_MENTION = new RegExp(`^${MENTION_RE.source}$`);

// ---------------------------------------------------------------- 节点

/** 代码块：样子照详情页（MarkdownRenderer 的 CodeBlockPre），右上角悬停出「复制代码」 */
function CodeBlockView({ node }: NodeViewProps) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const label = copied ? t('chat.markdownRenderer.codeCopied') : t('chat.markdownRenderer.copyCode');
  return (
    <NodeViewWrapper className="group relative my-2">
      <pre className={cn(CHAT_CODE_SURFACE_CLASS, CHAT_CODE_CLASS, 'whitespace-pre-wrap break-all p-4')}>
        <NodeViewContent<'code'> as="code" />
      </pre>
      <Tip text={label}>
        <button
          type="button"
          contentEditable={false}
          aria-label={label}
          className={cn(
            CHAT_ICON_BUTTON_CLASS,
            'absolute right-2 top-2 h-7 w-7 border border-[var(--msg-code-block-border)] bg-[var(--msg-code-block-bg)] text-[var(--msg-tool-text)]',
            'opacity-0 group-hover:opacity-100 focus-visible:opacity-100',
          )}
          onClick={() =>
            void navigator.clipboard.writeText(node.textContent).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            })
          }
        >
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
        </button>
      </Tip>
    </NodeViewWrapper>
  );
}

export const CodeBlock = Node.create({
  name: 'codeBlock',
  group: 'block',
  content: 'text*',
  marks: '',
  code: true,
  defining: true,
  addAttributes: () => ({ language: { default: null } }),
  parseHTML: () => [{ tag: 'pre', preserveWhitespace: 'full' }],
  renderHTML: () => ['pre', ['code', 0]],
  addNodeView: () => ReactNodeViewRenderer(CodeBlockView),
  addInputRules() {
    return [textblockTypeInputRule({ find: /^```([\w+#-]+)?\s$/, type: this.type, getAttributes: (m) => ({ language: m[1] || null }) })];
  },
});

/** 行内代码：样子照详情页的行内 code */
export const InlineCode = Mark.create({
  name: 'code',
  excludes: '_',
  code: true,
  inclusive: false,
  exitable: true,
  parseHTML: () => [{ tag: 'code' }],
  renderHTML: () => ['code', { class: 'font-mono rounded-[6px] px-[0.4em] py-[0.2em] bg-[var(--msg-md-inline-code-bg)]' }, 0],
  addInputRules() {
    return [markInputRule({ find: /(?<!`)`([^`]+)`$/, type: this.type })];
  },
});

/** 已经在列表项里时再打列表标记：只吞掉标记（打字习惯），不变成「- 文字」或嵌套的一层 */
const SwallowListMarker = Extension.create({
  name: 'teamSwallowListMarker',
  priority: 1000,
  addInputRules: () => [
    new InputRule({
      find: /^(?:[-+*•]|\d{1,9}[.)])\s$|^\d{1,9}、$/,
      handler: ({ state, range }) => {
        const $from = state.doc.resolve(range.from);
        if ($from.depth < 2 || $from.node(-1).type.name !== 'listItem') return null;
        state.tr.delete(range.from, range.to);
      },
    }),
  ],
});

export const RICH_EXTENSIONS = [CodeBlock, InlineCode, SwallowListMarker];

/** 编辑器根节点上的字号、行高、块间距和列表样式，和 Solo 消息正文（15px / 1.6）、详情页渲染（MarkdownRenderer 的 p / ul / ol）同一档 */
export const RICH_EDITOR_CLASS =
  'text-15 leading-[1.6] [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_p]:my-2 [&_li>p]:my-0 [&_li+li]:mt-1 ' +
  '[&_ul]:my-2 [&_ul]:ml-6 [&_ul]:list-disc [&_ol]:my-2 [&_ol]:ml-6 [&_ol]:list-decimal';

// ---------------------------------------------------------------- 按键

function insideCode(view: EditorView): boolean {
  return view.state.selection.$from.parent.type.name === 'codeBlock';
}

/** 代码块和「```」回车；返回 true 表示处理掉了 */
export function richKeyDown(view: EditorView, event: KeyboardEvent): boolean {
  const { state } = view;
  const { $from, empty } = state.selection;
  const atEnd = empty && $from.parentOffset === $from.parent.content.size;
  if (insideCode(view)) {
    if (event.key === 'Enter') {
      const text = $from.parent.textContent;
      // 末尾已经空了两行：去掉这两行，跳到代码块下面
      if (atEnd && text.endsWith('\n\n')) {
        view.dispatch(state.tr.delete($from.pos - 2, $from.pos));
        return exitCode(view.state, view.dispatch);
      }
      view.dispatch(state.tr.insertText('\n').scrollIntoView());
      return true;
    }
    if (event.key === 'ArrowDown' && atEnd && $from.after() === state.doc.content.size) return exitCode(state, view.dispatch);
    if (event.key === 'Backspace' && empty && $from.parentOffset === 0) {
      view.dispatch(state.tr.setBlockType($from.before(), $from.after(), state.schema.nodes.paragraph));
      return true;
    }
    return false;
  }
  // 空段落里再按回车不再多出一个空段：段落之间本来就隔着一行，多出的空段存成 Markdown 时会被去掉，弹窗里看到的就和存下来的不一样
  if (event.key === 'Enter' && !event.shiftKey && empty && $from.depth === 1 && $from.parent.type.name === 'paragraph' && $from.parent.content.size === 0) {
    return true;
  }
  if (event.key === 'Enter' && !event.shiftKey && atEnd && $from.parent.type.name === 'paragraph') {
    const m = /^```([\w+#-]*)$/.exec($from.parent.textContent);
    if (!m) return false;
    const tr = state.tr.delete($from.start(), $from.end());
    tr.setBlockType($from.start(), $from.start(), state.schema.nodes.codeBlock, { language: m[1] || null });
    tr.setSelection(TextSelection.create(tr.doc, $from.start()));
    view.dispatch(tr.scrollIntoView());
    return true;
  }
  return false;
}

// ---------------------------------------------------------------- Markdown → 文档

function inline(tokens: Token[]): JSONContent[] {
  const out: JSONContent[] = [];
  const text = (s: string) =>
    s.split('\n').forEach((part, i) => {
      if (i) out.push({ type: 'hardBreak' });
      if (part) out.push({ type: 'text', text: part });
    });
  for (const tok of tokens) {
    const mention = tok.type === 'link' ? FULL_MENTION.exec(tok.raw) : null;
    if (tok.type === 'codespan') {
      if ((tok as Tokens.Codespan).text) out.push({ type: 'text', text: (tok as Tokens.Codespan).text, marks: [{ type: 'code' }] });
    } else if (tok.type === 'br') out.push({ type: 'hardBreak' });
    else if (mention) out.push({ type: MENTION_NODE, attrs: { kind: mention[2], id: mention[3], label: mention[1].replace(/^@/, '') } });
    // 其余（加粗、链接、转义……）原样留成文字，保存时一字不差地写回去
    else text(tok.raw);
  }
  return out;
}

const paragraph = (content: JSONContent[]): JSONContent => (content.length ? { type: 'paragraph', content } : { type: 'paragraph' });

function blocks(tokens: Token[]): JSONContent[] {
  const out: JSONContent[] = [];
  for (const tok of tokens) {
    if (tok.type === 'space') continue;
    if (tok.type === 'paragraph' || tok.type === 'text') {
      const t = tok as Tokens.Paragraph | Tokens.Text;
      out.push(paragraph(inline(t.tokens ?? [{ type: 'text', raw: t.raw.replace(/\n+$/, '') } as Token])));
    } else if (tok.type === 'code') {
      const code = tok as Tokens.Code;
      out.push({ type: 'codeBlock', attrs: { language: code.lang || null }, ...(code.text ? { content: [{ type: 'text', text: code.text }] } : {}) });
    } else if (tok.type === 'list') {
      const list = tok as Tokens.List;
      out.push({
        type: list.ordered ? 'orderedList' : 'bulletList',
        attrs: list.ordered ? { start: Number(list.start) || 1 } : {},
        content: list.items.map((item) => {
          const content = blocks(item.tokens);
          if (content[0]?.type !== 'paragraph') content.unshift({ type: 'paragraph' });
          if (item.task) content[0].content = [{ type: 'text', text: item.checked ? '[x] ' : '[ ] ' }, ...(content[0].content ?? [])];
          return { type: 'listItem', content };
        }),
      });
    } else {
      // 标题、引用、分隔线、表格、HTML：编辑器里没有对应的块，原样留成文字
      out.push(paragraph(inline([{ type: 'text', raw: tok.raw.replace(/\n+$/, '') } as Token])));
    }
  }
  return out;
}

export function richMarkdownToDoc(md: string): JSONContent {
  const content = blocks(marked.lexer(md));
  return { type: 'doc', content: content.length ? content : [{ type: 'paragraph' }] };
}

// ---------------------------------------------------------------- 文档 → Markdown

const longestRun = (s: string) => Math.max(0, ...(s.match(/`+/g) ?? []).map((r) => r.length));

function inlineMarkdown(node: PMNode): string {
  const out: string[] = [];
  node.forEach((child) => {
    if (child.type.name === 'hardBreak') out.push('  \n');
    else if (child.type.name === MENTION_NODE) out.push(mentionMarkdown(child.attrs.kind, child.attrs.id, child.attrs.label));
    else if (child.isText && child.marks.some((m) => m.type.name === 'code')) {
      const text = child.text ?? '';
      const ticks = '`'.repeat(longestRun(text) + 1);
      const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
      out.push(ticks + pad + text + pad + ticks);
    } else out.push(child.text ?? '');
  });
  return out.join('');
}

function blockMarkdown(node: PMNode): string {
  const name = node.type.name;
  if (name === 'codeBlock') {
    const fence = '`'.repeat(Math.max(3, longestRun(node.textContent) + 1));
    return `${fence}${node.attrs.language ?? ''}\n${node.textContent}\n${fence}`;
  }
  if (name === 'bulletList' || name === 'orderedList') {
    const start = Number(node.attrs.start) || 1;
    const items: string[] = [];
    node.forEach((item, _offset, index) => {
      const marker = name === 'orderedList' ? `${start + index}. ` : '- ';
      const pad = ' '.repeat(marker.length);
      let body = '';
      let prev: PMNode | null = null;
      item.forEach((child) => {
        // 项里的第二段要空一行才不会并进第一段；嵌套列表、代码块紧跟着写
        if (prev) body += prev.type.name === 'paragraph' && child.type.name === 'paragraph' ? '\n\n' : '\n';
        body += blockMarkdown(child);
        prev = child;
      });
      items.push(body.split('\n').map((line, i) => (i ? (line ? pad + line : '') : marker + line)).join('\n'));
    });
    return items.join('\n');
  }
  return inlineMarkdown(node);
}

/** 能直接接在段落下一行的列表（CommonMark：无序列表、从 1 开始的有序列表可以打断段落） */
const interruptsParagraph = (node: PMNode) =>
  node.type.name === 'bulletList' || (node.type.name === 'orderedList' && (Number(node.attrs.start) || 1) === 1);

/** 整篇或复制出去的一段 → Markdown：块之间空一行（段落下面紧跟的列表除外，渲染一样），空段落不写 */
export function richToMarkdown(fragment: Fragment): string {
  let out = '';
  let prev: PMNode | null = null;
  fragment.forEach((node) => {
    const md = blockMarkdown(node);
    if (!md.trim()) return;
    if (prev) out += prev.type.name === 'paragraph' && interruptsParagraph(node) ? '\n' : '\n\n';
    out += md;
    prev = node;
  });
  return out;
}

/**
 * 评论框的富文本编辑器（照 Multica comment-input 的 ContentEditor，用已装的 Tiptap）：
 * 提及是不可拆的 chip 节点（成员 / 数字员工 / 小队 / @all 显示 `@名字`，任务显示实时的编号和标题），
 * 退格整块删；其余是纯文字，Enter 换行、Shift+Enter 软换行。进出都是 Markdown：一段一行，提及是
 * `[@名字](mention://…)`，粘贴 / 插入带结构化提及的 Markdown 时变成 chip。
 *
 *   <CommentEditor ref={editor} initial={md} label="写评论…" onChange={setMd} onTrigger={setTrigger} onKeyDown={keys} />
 *   editor.current?.replace(trigger.from, trigger.to, '[@Eve](mention://employee/e1) ');
 */
import { Node, type JSONContent } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import HardBreak from '@tiptap/extension-hard-break';
import History from '@tiptap/extension-history';
import Paragraph from '@tiptap/extension-paragraph';
import Placeholder from '@tiptap/extension-placeholder';
import Text from '@tiptap/extension-text';
import { Slice, type Fragment, type Node as PMNode } from '@tiptap/pm/model';
import { TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { EditorContent, NodeViewWrapper, ReactNodeViewRenderer, useEditor, type NodeViewProps } from '@tiptap/react';
import { forwardRef, useImperativeHandle, useRef } from 'react';

import { MENTION_RE, mentionMarkdown, type MentionKind } from '../issues/mentions';
import { detectSlash } from '../quick-actions/useQuickActionSlash';
import { MentionChip } from './MentionChip';

const MENTION_NODE = 'teamMention';

/** 光标前的 `@词` 或 `/词`（见 mentionQueryAt / detectSlash）；位置是编辑器里的位置 */
export interface ComposerTrigger {
  char: '@' | '/';
  query: string;
  from: number;
  to: number;
}

export interface CommentEditorHandle {
  /** 把 [from, to) 换成一段 Markdown，光标落到它后面 */
  replace(from: number, to: number, markdown: string): void;
  clear(): void;
  focus(): void;
}

const chipLabel = (kind: MentionKind, label: string) => (kind === 'issue' ? label : `@${label}`);

function MentionView({ node }: NodeViewProps) {
  const { kind, id, label } = node.attrs as { kind: MentionKind; id: string; label: string };
  return (
    <NodeViewWrapper as="span" className="inline" contentEditable={false}>
      <MentionChip kind={kind} id={id} label={chipLabel(kind, label)} />
    </NodeViewWrapper>
  );
}

const attr = (name: string, fallback: string) => ({
  default: fallback,
  parseHTML: (el: HTMLElement) => el.getAttribute(`data-${name}`) ?? fallback,
  renderHTML: (attrs: Record<string, string>) => ({ [`data-${name}`]: attrs[name] }),
});

export const TeamMention = Node.create({
  name: MENTION_NODE,
  inline: true,
  group: 'inline',
  atom: true,
  selectable: true,
  addAttributes: () => ({ kind: attr('kind', 'member'), id: attr('id', ''), label: attr('label', '') }),
  parseHTML: () => [{ tag: 'span[data-team-mention]' }],
  renderHTML: ({ node, HTMLAttributes }) => [
    'span',
    { ...HTMLAttributes, 'data-team-mention': '' },
    chipLabel(node.attrs.kind, node.attrs.label),
  ],
  renderText: ({ node }) => chipLabel(node.attrs.kind, node.attrs.label),
  addNodeView: () => ReactNodeViewRenderer(MentionView),
});

/** Markdown → 编辑器文档：一行一段，结构化提及变成 chip 节点 */
export function markdownToDoc(md: string): JSONContent {
  return {
    type: 'doc',
    content: md.split('\n').map((line) => {
      const content: JSONContent[] = [];
      let last = 0;
      for (const m of line.matchAll(new RegExp(MENTION_RE.source, 'g'))) {
        if (m.index! > last) content.push({ type: 'text', text: line.slice(last, m.index) });
        content.push({ type: MENTION_NODE, attrs: { kind: m[2], id: m[3], label: m[1].replace(/^@/, '') } });
        last = m.index! + m[0].length;
      }
      if (last < line.length) content.push({ type: 'text', text: line.slice(last) });
      return content.length ? { type: 'paragraph', content } : { type: 'paragraph' };
    }),
  };
}

/** 编辑器内容（整篇或复制出去的一段）→ Markdown */
export function fragmentToMarkdown(fragment: Fragment): string {
  const out: string[] = [];
  let blocks = 0;
  fragment.forEach((node: PMNode) => {
    if (node.isTextblock) out.push((blocks++ ? '\n' : '') + fragmentToMarkdown(node.content));
    else if (node.isText) out.push(node.text ?? '');
    else if (node.type.name === 'hardBreak') out.push('\n');
    else if (node.type.name === MENTION_NODE) out.push(mentionMarkdown(node.attrs.kind, node.attrs.id, node.attrs.label));
  });
  return out.join('');
}

/**
 * 光标前的 `@词`；返回 [起点, 查询词]。`@` 前面是开头、空白、中文或中文标点（「总结差异，@」）都算；
 * 紧跟英文字母数字（邮箱 a@b）、`.` `/` `:`（链接）或 chip 时不算。
 */
export function mentionQueryAt(text: string, caret: number): [number, string] | null {
  const m = /(^|[^\w./:@\ufffc-])@([^\s@\]]*)$/.exec(text.slice(0, caret));
  return m ? [caret - m[2].length - 1, m[2]] : null;
}

/** 每个叶子节点在 textBetween 里占一个字符，下标就等于段内位置；chip 不算空白，紧跟 chip 的 `@` 不触发 */
const leafText = (node: PMNode) => (node.type.name === 'hardBreak' ? '\n' : '\ufffc');

function triggerAt(view: EditorView): ComposerTrigger | null {
  const { $from, empty } = view.state.selection;
  if (!empty) return null;
  const before = $from.parent.textBetween(0, $from.parentOffset, undefined, leafText);
  const at = mentionQueryAt(before, before.length);
  if (at) return { char: '@', query: at[1], from: $from.start() + at[0], to: $from.pos };
  const slash = detectSlash(before, before.length);
  return slash ? { char: '/', query: slash.query, from: $from.start() + slash.from, to: $from.pos } : null;
}

function insertMarkdown(view: EditorView, from: number, to: number, md: string) {
  const doc = view.state.schema.nodeFromJSON(markdownToDoc(md));
  const tr = view.state.tr.replace(from, to, new Slice(doc.content, 1, 1));
  tr.setSelection(TextSelection.create(tr.doc, tr.mapping.map(to)));
  view.dispatch(tr.scrollIntoView());
}

export const CommentEditor = forwardRef<
  CommentEditorHandle,
  {
    initial: string;
    /** 无障碍名称兼占位文字 */
    label: string;
    autoFocus?: boolean;
    onChange: (markdown: string) => void;
    onTrigger: (trigger: ComposerTrigger | null) => void;
    /** 返回 true 表示处理掉了（弹层选择、发送等） */
    onKeyDown: (event: KeyboardEvent) => boolean;
  }
>(function CommentEditor({ initial, label, autoFocus, onChange, onTrigger, onKeyDown }, ref) {
  const handlers = useRef({ onChange, onTrigger, onKeyDown });
  handlers.current = { onChange, onTrigger, onKeyDown };

  const editor = useEditor({
    autofocus: autoFocus ? 'end' : false,
    extensions: [Document, Paragraph, Text, HardBreak, History, Placeholder.configure({ placeholder: label }), TeamMention],
    content: markdownToDoc(initial),
    editorProps: {
      attributes: {
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-label': label,
        class: 'max-h-[40vh] min-h-[72px] w-full overflow-y-auto whitespace-pre-wrap break-words p-3 text-sm outline-none',
      },
      handleKeyDown: (_view, event) => handlers.current.onKeyDown(event),
      clipboardTextSerializer: (slice) => fragmentToMarkdown(slice.content),
      handlePaste: (view, event) => {
        const text = event.clipboardData?.getData('text/plain') ?? '';
        if (!new RegExp(MENTION_RE.source).test(text)) return false;
        const { from, to } = view.state.selection;
        insertMarkdown(view, from, to, text);
        return true;
      },
    },
    onUpdate: ({ editor: e }) => {
      handlers.current.onChange(fragmentToMarkdown(e.state.doc.content));
      handlers.current.onTrigger(triggerAt(e.view));
    },
    onSelectionUpdate: ({ editor: e }) => handlers.current.onTrigger(triggerAt(e.view)),
    onBlur: () => handlers.current.onTrigger(null),
  });

  useImperativeHandle(
    ref,
    () => ({
      replace(from, to, md) {
        if (!editor) return;
        insertMarkdown(editor.view, from, to, md);
        editor.view.focus();
      },
      clear() {
        editor?.commands.clearContent(true);
      },
      focus() {
        editor?.commands.focus('end');
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [editor],
  );

  return <EditorContent editor={editor} />;
});

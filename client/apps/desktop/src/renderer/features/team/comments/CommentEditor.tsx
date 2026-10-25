/**
 * 评论框的富文本编辑器（照 Multica comment-input 的 ContentEditor，用已装的 Tiptap）：
 * 提及是不可拆的 chip 节点（成员 / 数字员工 / 小队 / @all 显示 `@名字`，任务显示实时的编号和标题），
 * 退格整块删；其余是纯文字，Enter 换行、Shift+Enter 软换行。进出都是 Markdown：一段一行，提及是
 * `[@名字](mention://…)`，粘贴 / 插入带结构化提及的 Markdown 时变成 chip。
 *
 * `lists` 打开后（新建任务的描述用）：行首「- 」「1. 」变成真正的列表（复用 Solo 输入框的列表节点，Enter 续下一项、
 * 空项 Enter / 退格退出），``` 围起来的代码行用等宽字体；进出仍是 Markdown。
 *
 *   <CommentEditor ref={editor} initial={md} label="写评论…" onChange={setMd} onTrigger={setTrigger} onKeyDown={keys} />
 *   editor.current?.replace(trigger.from, trigger.to, '[@Eve](mention://employee/e1) ');
 */
import { Extension, Node, type JSONContent } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import HardBreak from '@tiptap/extension-hard-break';
import History from '@tiptap/extension-history';
import Paragraph from '@tiptap/extension-paragraph';
import Placeholder from '@tiptap/extension-placeholder';
import Text from '@tiptap/extension-text';
import { Slice, type Fragment, type Node as PMNode } from '@tiptap/pm/model';
import { Plugin, TextSelection } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import { EditorContent, NodeViewWrapper, ReactNodeViewRenderer, useEditor, type NodeViewProps } from '@tiptap/react';
import { forwardRef, useImperativeHandle, useRef } from 'react';

import {
  ComposerBulletList,
  ComposerListItem,
  ComposerOrderedList,
  handleStructuredListBackspace,
  handleStructuredListBreak,
} from '@/components/new-chat/ComposerListNodes';
import { normalizeComposerDocumentJSON } from '@/lib/composerListDocument';
import { cn } from '@/lib/utils';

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

/** Markdown → 编辑器文档：一行一段，结构化提及变成 chip 节点；`lists` 时行首列表标记变成列表节点 */
export function markdownToDoc(md: string, lists = false): JSONContent {
  const doc: JSONContent = {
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
  return lists ? normalizeComposerDocumentJSON(doc) : doc;
}

const isList = (node: PMNode) => node.type.name === 'bulletList' || node.type.name === 'orderedList';

/** 列表节点 → Markdown（`- ` / `1. `，嵌套按标记宽度缩进） */
function listToMarkdown(list: PMNode, indent: string): string {
  const lines: string[] = [];
  const start = Number(list.attrs.start) || 1;
  list.forEach((item, _offset, index) => {
    const marker = list.type.name === 'orderedList' ? `${start + index}. ` : '- ';
    const pad = indent + ' '.repeat(marker.length);
    let first = true;
    item.forEach((child) => {
      if (child.isTextblock) {
        lines.push((first ? indent + marker : pad) + fragmentToMarkdown(child.content));
        first = false;
      } else if (isList(child)) lines.push(listToMarkdown(child, pad));
    });
  });
  return lines.join('\n');
}

/** 编辑器内容（整篇或复制出去的一段）→ Markdown */
export function fragmentToMarkdown(fragment: Fragment): string {
  const out: string[] = [];
  let blocks = 0;
  fragment.forEach((node: PMNode) => {
    if (node.isTextblock) out.push((blocks++ ? '\n' : '') + fragmentToMarkdown(node.content));
    else if (isList(node)) out.push((blocks++ ? '\n' : '') + listToMarkdown(node, ''));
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

function insertMarkdown(view: EditorView, from: number, to: number, md: string, lists = false) {
  const doc = view.state.schema.nodeFromJSON(markdownToDoc(md, lists));
  const tr = view.state.tr.replace(from, to, new Slice(doc.content, 1, 1));
  tr.setSelection(TextSelection.create(tr.doc, tr.mapping.map(to)));
  view.dispatch(tr.scrollIntoView());
}

const FENCE_RE = /^ {0,3}(```|~~~)/;

/** ``` 围起来的行（含围栏行）用等宽字体：只看顶层段落，围栏不闭合时一直到文末 */
const CodeFenceLines = Extension.create({
  name: 'teamCodeFenceLines',
  addProseMirrorPlugins: () => [
    new Plugin({
      props: {
        decorations: (state) => {
          const decos: Decoration[] = [];
          let open = false;
          state.doc.forEach((node, pos) => {
            if (node.type.name !== 'paragraph') return;
            const fence = FENCE_RE.test(node.textContent);
            if (open || fence) decos.push(Decoration.node(pos, pos + node.nodeSize, { class: 'font-mono text-[13px]' }));
            if (fence) open = !open;
          });
          return DecorationSet.create(state.doc, decos);
        },
      },
    }),
  ],
});

const LIST_EXTENSIONS = [ComposerListItem, ComposerBulletList, ComposerOrderedList, CodeFenceLines];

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
    /** 列表和代码行（见文件头） */
    lists?: boolean;
    /** 换掉默认的高度和内边距（默认是评论框的样子） */
    className?: string;
  }
>(function CommentEditor({ initial, label, autoFocus, onChange, onTrigger, onKeyDown, lists = false, className }, ref) {
  const handlers = useRef({ onChange, onTrigger, onKeyDown });
  handlers.current = { onChange, onTrigger, onKeyDown };

  const editor = useEditor({
    autofocus: autoFocus ? 'end' : false,
    extensions: [
      Document,
      Paragraph,
      Text,
      HardBreak,
      History,
      Placeholder.configure({ placeholder: label }),
      TeamMention,
      ...(lists ? LIST_EXTENSIONS : []),
    ],
    content: markdownToDoc(initial, lists),
    editorProps: {
      attributes: {
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-label': label,
        class: cn(
          'w-full whitespace-pre-wrap break-words text-sm outline-none',
          lists && '[&_li>p]:my-0 [&_ol]:list-decimal [&_ol]:pl-5 [&_ul]:list-disc [&_ul]:pl-5',
          className ?? 'max-h-[40vh] min-h-[72px] overflow-y-auto p-3',
        ),
      },
      handleKeyDown: (view, event) => {
        if (handlers.current.onKeyDown(event)) return true;
        if (!lists || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return false;
        if (event.key === 'Enter' && !event.shiftKey) return handleStructuredListBreak(view);
        if (event.key === 'Backspace') return handleStructuredListBackspace(view);
        return false;
      },
      clipboardTextSerializer: (slice) => fragmentToMarkdown(slice.content),
      handlePaste: (view, event) => {
        const text = event.clipboardData?.getData('text/plain') ?? '';
        // 带结构化提及的、或（lists 时）带列表行的多行文本按 Markdown 插入；其余交给默认粘贴
        const listRows = lists && /^\s*([-+*]|\d+[.)])\s/m.test(text);
        if (!listRows && !new RegExp(MENTION_RE.source).test(text)) return false;
        const { from, to } = view.state.selection;
        insertMarkdown(view, from, to, text, lists);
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
        insertMarkdown(editor.view, from, to, md, lists);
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

/**
 * 评论框的富文本编辑器（照 Multica comment-input 的 ContentEditor，用已装的 Tiptap）：
 * 提及是不可拆的 chip 节点（成员 / 数字员工 / 小队 / @all 显示 `@名字`，任务显示实时的编号和标题，项目显示图标和名称），
 * 退格整块删；其余是纯文字，Enter 换行、Shift+Enter 软换行。进出都是 Markdown：一段一行，提及是
 * `[@名字](mention://…)`，粘贴 / 插入带结构化提及的 Markdown 时变成 chip。
 *
 * `onFiles` 给了时（评论、任务描述）：粘贴 / 拖进来的文件交给它上传（照 Multica extensions/file-upload 的 handlePaste / handleDrop）。
 *
 * `resolveIssueRef` 给了时（评论框）：打完任务编号再敲空格 / 标点、或粘贴进编号，就地换成任务 chip（见 issueAutolink）。
 *
 * `lists` 打开后（任务描述、评论、新建任务用）：所见即所得，和详情页渲染同一套 Markdown 规则（见 richMarkdown / richNodes）：
 * 标题、加粗、斜体、删除线、链接、引用、列表（复用 Solo 输入框的列表节点，Enter 续下一项、空项 Enter / 退格退出）、任务清单、
 * ``` 代码块、`行内代码`、表格、图片，段落之间空一行；Cmd/Ctrl+B / I / Shift+S / E 加粗 / 斜体 / 删除线 / 代码，Cmd/Ctrl+K 加链接，
 * 选中文字出浮动工具栏（RichBubbleMenu，含 ==高亮== 和在任务里时的「创建子任务」）；Cmd/Ctrl 点链接在系统浏览器打开，鼠标停在链接上出地址卡片（复制 / 打开，见 useLinkHoverCard）。
 * 智能符号（`->` 变 →、弯引号，Typography）在代码块和行内代码外生效。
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
import { forwardRef, useImperativeHandle, useRef, useState } from 'react';

import {
  ComposerBulletList,
  ComposerListItem,
  ComposerOrderedList,
  handleStructuredListBackspace,
  handleStructuredListBreak,
} from '@/components/new-chat/ComposerListNodes';
import { cn } from '@/lib/utils';

import { dedupFiles } from '../issues/attachments';
import { MENTION_RE, mentionMarkdown, mentionText, type MentionKind } from '../issues/mentions';
import { detectSlash } from '../quick-actions/useQuickActionSlash';
import { issueAutolink, type IssueRefResolver } from './issueAutolink';
import { MentionChip } from './MentionChip';
import { useLinkHoverCard } from './MentionHoverCard';
import { RICH_EDITOR_CLASS, RICH_EXTENSIONS, richKeyDown, richMarkdownToDoc, richToMarkdown } from './richMarkdown';
import { attachmentRef } from './attachmentImage';
import { taskItemEnter } from './richNodes';
import { RichBubbleMenu, type CreatedSubIssue } from './RichBubbleMenu';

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
  /** 在光标处放上传好的文件：图片嵌进正文原位，其余文件是光标所在段落后面的一张文件卡片（见 richNodes） */
  insertAttachment(blob: { id: string; filename: string; content_type: string }): void;
  /** 光标在列表项、代码块、引用、表格里：回车是编辑器自己的换行 / 续项，发送框不要把它当发送键 */
  inBlock(): boolean;
}

function MentionView({ node }: NodeViewProps) {
  const { kind, id, label } = node.attrs as { kind: MentionKind; id: string; label: string };
  return (
    <NodeViewWrapper as="span" className="inline" contentEditable={false}>
      <MentionChip kind={kind} id={id} label={mentionText(kind, label)} />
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
    mentionText(node.attrs.kind, node.attrs.label),
  ],
  renderText: ({ node }) => mentionText(node.attrs.kind, node.attrs.label),
  addNodeView: () => ReactNodeViewRenderer(MentionView),
});

/** Markdown → 编辑器文档：一行一段，结构化提及变成 chip 节点；`lists` 时按 Markdown 块（见 richMarkdown） */
export function markdownToDoc(md: string, lists = false): JSONContent {
  if (lists) return richMarkdownToDoc(md);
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

const LIST_LINE = /^\s*([-+*]|\d+[.)])\s/;
const FENCE_LINE = /^ {0,3}(```|~~~|\$\$\s*$)/;
const TABLE_LINE = /^\s*\|/;
const QUOTE_LINE = /^\s*>/;
/** 粘贴的纯文本里有 Markdown 结构（列表、围栏、行内代码、标题、引用、加粗、链接、图片、表格）时按 Markdown 插入 */
const MARKDOWN_HINT = /^\s*([-+*]|\d+[.)])\s|^ {0,3}(```|~~~)|`[^`\n]+`|^#{1,6}\s|^>\s|\*\*[^*\n]+\*\*|!?\[[^\]\n]*\]\([^)\n]+\)|^\|.+\|/m;

/**
 * 粘贴「一行一段」的纯文本（需求、清单）：代码围栏外，下一行既不是列表行也不缩进时补一个空行，
 * 普通行各自成段，列表在下一条普通行处结束（不然「设计：」会被并进上一个列表项）。
 */
export function paragraphize(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let fenced = false;
  lines.forEach((line, i) => {
    out.push(line);
    if (FENCE_LINE.test(line)) fenced = !fenced;
    const next = lines[i + 1];
    if (fenced || next === undefined || !line.trim() || !next.trim()) return;
    if (LIST_LINE.test(next) || /^\s/.test(next)) return;
    // 表格行、引用行挨着写才是一张表 / 一个引用
    if ((TABLE_LINE.test(line) && TABLE_LINE.test(next)) || (QUOTE_LINE.test(line) && QUOTE_LINE.test(next))) return;
    out.push('');
  });
  return out.join('\n');
}

function insertMarkdown(view: EditorView, from: number, to: number, md: string, lists = false) {
  const { content } = view.state.schema.nodeFromJSON(markdownToDoc(md, lists));
  // 首尾是段落就接进光标所在的段落；列表、代码块整块插入
  const open = (n: PMNode | null) => (n?.type.name === 'paragraph' ? 1 : 0);
  const tr = view.state.tr.replace(from, to, new Slice(content, open(content.firstChild), open(content.lastChild)));
  tr.setSelection(TextSelection.create(tr.doc, tr.mapping.map(to)));
  view.dispatch(tr.scrollIntoView());
}

// 列表项不进 block 组：否则 content 里的 `block*` 把 listItem 当成合法子块，Shift-Tab 退出嵌套列表时 liftTarget 会把子项直接放进上一项，而不是并入外层列表
const TeamListItem = ComposerListItem.extend({ group: '' });
const LIST_EXTENSIONS = [TeamListItem, ComposerBulletList, ComposerOrderedList, ...RICH_EXTENSIONS];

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
    /** 所见即所得的 Markdown（见文件头） */
    lists?: boolean;
    /** 换掉默认的高度和内边距（默认是评论框的样子） */
    className?: string;
    /** 粘贴 / 拖进来的文件（见文件头）；不给时文件粘贴、拖放走浏览器默认 */
    onFiles?: (files: File[]) => void;
    /** 边打边把任务编号转成 chip（见文件头）；挂载时给了才启用 */
    resolveIssueRef?: IssueRefResolver;
    /** 在某个任务的描述 / 评论里才给：选中文字的浮条上出「用选中内容创建子任务」（见 RichBubbleMenu）；`lists` 时才有浮条 */
    onCreateSubIssue?: (title: string) => Promise<CreatedSubIssue>;
  }
>(function CommentEditor({ initial, label, autoFocus, onChange, onTrigger, onKeyDown, lists = false, className, onFiles, resolveIssueRef, onCreateSubIssue }, ref) {
  const handlers = useRef({ onChange, onTrigger, onKeyDown, onFiles });
  handlers.current = { onChange, onTrigger, onKeyDown, onFiles };
  const resolver = useRef(resolveIssueRef);
  resolver.current = resolveIssueRef;
  const [linkOpen, setLinkOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const linkCard = useLinkHoverCard(box);
  const [autolink] = useState(() => (resolveIssueRef ? [issueAutolink(MENTION_NODE, resolver)] : []));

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
      ...autolink,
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
          lists && RICH_EDITOR_CLASS,
          className ?? 'max-h-[40vh] min-h-[72px] overflow-y-auto p-3',
        ),
      },
      handleKeyDown: (view, event) => {
        if (handlers.current.onKeyDown(event)) return true;
        if (lists && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
          event.preventDefault();
          if (!view.state.selection.empty || view.state.selection.$from.marks().some((m) => m.type.name === 'link')) setLinkOpen(true);
          return true;
        }
        if (!lists || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return false;
        if (richKeyDown(view, event)) return true;
        if (event.key === 'Enter' && !event.shiftKey) return taskItemEnter(view) || handleStructuredListBreak(view);
        if (event.key === 'Backspace') return handleStructuredListBackspace(view);
        return false;
      },
      clipboardTextSerializer: (slice) => (lists ? richToMarkdown(slice.content) : fragmentToMarkdown(slice.content)),
      handlePaste: (view, event) => {
        const files = event.clipboardData?.files;
        if (files?.length && handlers.current.onFiles) {
          handlers.current.onFiles(dedupFiles(files));
          return true;
        }
        const text = event.clipboardData?.getData('text/plain') ?? '';
        // 带结构化提及的、或（lists 时）带列表行 / 代码的文本按 Markdown 插入；其余交给默认粘贴
        // 多行纯文本（lists 时）也按段落插入，见 paragraphize
        const markdown = lists && (text.includes('\n') || MARKDOWN_HINT.test(text));
        if (!markdown && !new RegExp(MENTION_RE.source).test(text)) return false;
        const { from, to } = view.state.selection;
        insertMarkdown(view, from, to, lists ? paragraphize(text) : text, lists);
        return true;
      },
      handleClick: (_view, _pos, event) => {
        // Cmd / Ctrl 点链接在系统浏览器打开；直接点只是放光标
        const a = (event.target as HTMLElement | null)?.closest?.('a[href]');
        if (!lists || !a || !(event.metaKey || event.ctrlKey)) return false;
        void window.electronAPI?.openExternal(a.getAttribute('href') ?? '');
        return true;
      },
      handleDrop: (view, event) => {
        const files = (event as DragEvent).dataTransfer?.files;
        if (!files?.length || !handlers.current.onFiles) return false;
        // 图片落在鼠标放开的位置
        const at = lists ? view.posAtCoords({ left: (event as DragEvent).clientX, top: (event as DragEvent).clientY }) : null;
        if (at) view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(at.pos))));
        // 标记已处理，外层输入框的投放区（useFileDropZone）不再传一遍
        event.preventDefault();
        handlers.current.onFiles(dedupFiles(files));
        return true;
      },
    },
    onUpdate: ({ editor: e }) => {
      handlers.current.onChange(lists ? richToMarkdown(e.state.doc.content) : fragmentToMarkdown(e.state.doc.content));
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
      inBlock() {
        if (!editor) return false;
        const { $from } = editor.state.selection;
        for (let d = $from.depth; d > 0; d--) if (['listItem', 'codeBlock', 'rawBlock', 'blockquote', 'tableCell', 'tableHeader'].includes($from.node(d).type.name)) return true;
        return false;
      },
      insertAttachment(blob) {
        if (!editor) return;
        const ref = attachmentRef(blob.id);
        if (blob.content_type.startsWith('image/')) editor.chain().focus().setImage({ src: ref, alt: blob.filename }).run();
        else {
          // 文件卡片是块：放在光标所在段落后面
          const { $to } = editor.state.selection;
          editor.chain().focus().insertContentAt($to.after($to.depth > 0 ? 1 : 0), { type: 'fileCard', attrs: { id: blob.id, name: blob.filename } }).run();
        }
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [editor],
  );

  return (
    // contents：只为挂悬停监听，不占布局
    <div ref={box} className="contents">
      {linkCard}
      <EditorContent editor={editor} />
      {lists && editor && <RichBubbleMenu editor={editor} linkOpen={linkOpen} onLinkOpenChange={setLinkOpen} onCreateSubIssue={onCreateSubIssue} />}
    </div>
  );
});

/**
 * 选区浮动工具栏（照 Multica editor/bubble-menu）：选中文字后出现在选区上方——标题 1/2/3、加粗、斜体、删除线、代码、链接、
 * 无序 / 有序 / 待办列表、引用；点链接在工具栏里换成地址输入（Enter 应用，可移除）。Cmd/Ctrl+K 同样打开（见 CommentEditor）。
 * 代码块和原样保留块里不出。
 */
import type { Editor } from '@tiptap/core';
import { liftListItem, wrapInList } from '@tiptap/pm/schema-list';
import { TextSelection } from '@tiptap/pm/state';
import { BubbleMenu } from '@tiptap/react/menus';
import { Bold, Check, Code, Heading1, Heading2, Heading3, Italic, Link2, List, ListOrdered, ListTodo, Quote, Strikethrough, Unlink, X } from 'lucide-react';
import { useEffect, useReducer, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

const BTN = 'flex h-7 w-7 items-center justify-center rounded text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]';

/** 无序 / 有序列表开关：已经是这种列表就退出，是另一种就换类型，不在列表里就包成列表 */
function toggleList(editor: Editor, name: 'bulletList' | 'orderedList') {
  const { state, view } = editor;
  const type = state.schema.nodes[name];
  const { $from } = state.selection;
  for (let d = $from.depth; d > 0; d--) {
    const list = $from.node(d);
    if (list.type.name !== 'bulletList' && list.type.name !== 'orderedList') continue;
    if (list.type === type) liftListItem(state.schema.nodes.listItem)(state, view.dispatch);
    else view.dispatch(state.tr.setNodeMarkup($from.before(d), type));
    view.focus();
    return;
  }
  wrapInList(type)(state, view.dispatch);
  view.focus();
}

/** 把选区所在列表项变成任务项（不在列表里先包成无序列表）；已经是任务项就变回普通项 */
function toggleTaskList(editor: Editor) {
  if (!editor.isActive('listItem')) toggleList(editor, 'bulletList');
  const { $from } = editor.state.selection;
  for (let d = $from.depth; d > 0; d--) {
    const item = $from.node(d);
    if (item.type.name !== 'listItem') continue;
    editor.view.dispatch(editor.state.tr.setNodeMarkup($from.before(d), undefined, { ...item.attrs, checked: item.attrs.checked == null ? false : null }));
    return;
  }
}

const ACTIVE_MARKS = ['bold', 'italic', 'strike', 'code', 'link', 'bulletList', 'orderedList', 'blockquote'];
const activeSignature = (editor: Editor) =>
  [
    ...ACTIVE_MARKS.map((name) => editor.isActive(name)),
    [1, 2, 3].map((level) => editor.isActive('heading', { level })),
    editor.isActive('listItem') && editor.getAttributes('listItem').checked != null,
  ].join();

const BUBBLE_OPTIONS = { placement: 'top', offset: 8 } as const;
const shouldShow = ({ editor: e, from, to }: { editor: Editor; from: number; to: number }) =>
  e.isEditable && from !== to && e.state.selection instanceof TextSelection && !e.isActive('codeBlock') && !e.isActive('rawBlock');

export function RichBubbleMenu({ editor, linkOpen, onLinkOpenChange }: { editor: Editor; linkOpen: boolean; onLinkOpenChange: (open: boolean) => void }) {
  const { t } = useTranslation('teamIssues');
  const [href, setHref] = useState('');
  const input = useRef<HTMLInputElement>(null);
  // 选区、标记一变，按钮的按下状态跟着变；只在按下状态真的变了时重画（BubbleMenu 自己也会发 transaction，不能每次都重画）
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const seen = useRef('');
  useEffect(() => {
    const onTransaction = () => {
      const sig = activeSignature(editor);
      if (sig === seen.current) return;
      seen.current = sig;
      rerender();
    };
    editor.on('transaction', onTransaction);
    return () => void editor.off('transaction', onTransaction);
  }, [editor]);
  useEffect(() => {
    if (!linkOpen) return;
    setHref((editor.getAttributes('link').href as string | undefined) ?? '');
    requestAnimationFrame(() => input.current?.focus());
  }, [linkOpen, editor]);

  const apply = () => {
    const value = href.trim();
    const chain = editor.chain().focus().extendMarkRange('link');
    (value ? chain.setLink({ href: /^[a-z][\w+.-]*:/i.test(value) ? value : `https://${value}` }) : chain.unsetLink()).run();
    onLinkOpenChange(false);
  };
  const btn = (label: string, active: boolean, run: () => void, icon: ReactNode) => (
    <Tip text={label}>
      <button
        type="button"
        aria-label={label}
        aria-pressed={active}
        data-bubble-action={label}
        className={cn(BTN, active && 'bg-[var(--surface-hover)] text-[var(--text-primary)]')}
        onMouseDown={(e) => e.preventDefault()}
        onClick={run}
      >
        {icon}
      </button>
    </Tip>
  );
  const chain = () => editor.chain().focus();
  const sep = <span className="mx-0.5 h-4 w-px bg-[var(--border-default)]" />;

  return (
    <BubbleMenu
      editor={editor}
      options={BUBBLE_OPTIONS}
      shouldShow={shouldShow}
      className="z-50 flex items-center gap-0.5 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] p-1 shadow-[var(--shadow-menu)]"
    >
      {linkOpen ? (
        <div className="flex items-center gap-1" data-link-editor>
          <input
            ref={input}
            value={href}
            aria-label={t('editor.url')}
            placeholder="https://"
            className="h-7 w-64 rounded bg-transparent px-2 text-sm outline-none placeholder:text-[var(--text-tertiary)]"
            onChange={(e) => setHref(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                apply();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                onLinkOpenChange(false);
                editor.commands.focus();
              }
            }}
          />
          {btn(t('editor.linkApply'), false, apply, <Check className="h-4 w-4" />)}
          {editor.isActive('link') && btn(t('editor.linkRemove'), false, () => { chain().extendMarkRange('link').unsetLink().run(); onLinkOpenChange(false); }, <Unlink className="h-4 w-4" />)}
          {btn(t('editor.linkClose'), false, () => { onLinkOpenChange(false); editor.commands.focus(); }, <X className="h-4 w-4" />)}
        </div>
      ) : (
        <>
          {btn(t('editor.heading1'), editor.isActive('heading', { level: 1 }), () => chain().toggleHeading({ level: 1 }).run(), <Heading1 className="h-4 w-4" />)}
          {btn(t('editor.heading2'), editor.isActive('heading', { level: 2 }), () => chain().toggleHeading({ level: 2 }).run(), <Heading2 className="h-4 w-4" />)}
          {btn(t('editor.heading3'), editor.isActive('heading', { level: 3 }), () => chain().toggleHeading({ level: 3 }).run(), <Heading3 className="h-4 w-4" />)}
          {sep}
          {btn(t('editor.bold'), editor.isActive('bold'), () => chain().toggleBold().run(), <Bold className="h-4 w-4" />)}
          {btn(t('editor.italic'), editor.isActive('italic'), () => chain().toggleItalic().run(), <Italic className="h-4 w-4" />)}
          {btn(t('editor.strike'), editor.isActive('strike'), () => chain().toggleStrike().run(), <Strikethrough className="h-4 w-4" />)}
          {btn(t('editor.code'), editor.isActive('code'), () => chain().toggleCode().run(), <Code className="h-4 w-4" />)}
          {btn(t('editor.link'), editor.isActive('link'), () => onLinkOpenChange(true), <Link2 className="h-4 w-4" />)}
          {sep}
          {btn(t('editor.bulletList'), editor.isActive('bulletList'), () => toggleList(editor, 'bulletList'), <List className="h-4 w-4" />)}
          {btn(t('editor.orderedList'), editor.isActive('orderedList'), () => toggleList(editor, 'orderedList'), <ListOrdered className="h-4 w-4" />)}
          {btn(t('editor.taskList'), editor.isActive('listItem') && editor.getAttributes('listItem').checked != null, () => toggleTaskList(editor), <ListTodo className="h-4 w-4" />)}
          {btn(t('editor.quote'), editor.isActive('blockquote'), () => chain().toggleBlockquote().run(), <Quote className="h-4 w-4" />)}
        </>
      )}
    </BubbleMenu>
  );
}

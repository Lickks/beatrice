// @vitest-environment jsdom
import { TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { CommentEditor, type CommentEditorHandle } from '../../comments/CommentEditor';
import { messageLinkMarkdown } from '../model';

afterEach(cleanup);

async function mount(initial: string) {
  let md = initial;
  const handle = { current: null as CommentEditorHandle | null };
  const { container } = render(
    <CommentEditor ref={(h) => { handle.current = h; }} lists initial={initial} label="desc" onChange={(v) => (md = v)} onTrigger={() => {}} onKeyDown={() => false} />,
  );
  const dom = await waitFor(() => {
    const el = container.querySelector('[aria-label="desc"]') as (HTMLElement & { editor?: { view: EditorView } }) | null;
    if (!el?.editor) throw new Error('editor not ready');
    return el;
  });
  const view = dom.editor!.view;
  return { dom, view, handle: handle.current!, md: () => { handle.current!.flush(); return md; } };
}

const LINK = 'beatrice://team/s1/chat/c1?message=m1';

describe('团队对话「添加到当前对话」照 Solo 放进输入框', () => {
  it('消息链接插在上次的光标处，文字是消息摘要', async () => {
    const { dom, view, handle, md } = await mount('hello world');
    fireEvent.focus(dom);
    // 光标放在 hello 后面，再失焦（点消息菜单时输入框会失焦）
    act(() => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 6))));
    fireEvent.blur(dom);
    act(() => handle.insertMarkdown(messageLinkMarkdown('**部署** 已完成\n\n详情见日志', 'm1', LINK), 'cursor'));
    expect(md()).toBe(`hello[部署 已完成 详情见日志](${LINK}) world`);
  });

  it('输入框没聚焦过：链接接在末尾', async () => {
    const { handle, md } = await mount('hello');
    act(() => handle.insertMarkdown(messageLinkMarkdown('hi', 'm1', LINK), 'cursor'));
    expect(md()).toBe(`hello[hi](${LINK})`);
  });

  it('引用块接在正文末尾，光标落在它后面的空行', async () => {
    const { dom, view, handle, md } = await mount('first line');
    fireEvent.focus(dom);
    act(() => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1))));
    act(() => handle.insertMarkdown('> quoted\n> text', 'end'));
    act(() => view.dispatch(view.state.tr.insertText('after')));
    // 团队 Markdown 里单个换行就是换行（remarkBreaks），引用里的分行原样保留
    expect(md()).toBe('first line\n\n> quoted  \n> text\n\nafter');
  });

  it('空输入框放引用：前面不留空行', async () => {
    const { handle, md } = await mount('');
    act(() => handle.insertMarkdown('> quoted', 'end'));
    expect(md()).toBe('> quoted');
  });

  it('没有文字的消息用短 id；方括号不破坏链接语法', () => {
    expect(messageLinkMarkdown('', 'abcdefghijklmnop', LINK)).toBe(`[abcdefgh…mnop](${LINK})`);
    expect(messageLinkMarkdown('see [x] here', 'm1', LINK)).toBe(`[see x here](${LINK})`);
  });
});

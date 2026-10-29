// @vitest-environment jsdom
import type { EditorView } from '@tiptap/pm/view';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { CommentEditor } from '../CommentEditor';

afterEach(cleanup);

const BIG = 'x'.repeat(4000);

async function mount(initial: string, onKeyDown: (md: string) => void = () => {}) {
  const calls: string[] = [];
  const { container, unmount } = render(
    <CommentEditor
      lists
      initial={initial}
      label="desc"
      onChange={(v) => calls.push(v)}
      onTrigger={() => {}}
      onKeyDown={() => (onKeyDown(calls[calls.length - 1] ?? initial), false)}
    />,
  );
  const dom = await waitFor(() => {
    const el = container.querySelector('[aria-label="desc"]') as (HTMLElement & { editor?: { view: EditorView } }) | null;
    if (!el?.editor) throw new Error('editor not ready');
    return el;
  });
  return { view: dom.editor!.view, calls, unmount };
}

const type = (view: EditorView, text: string) =>
  act(() => {
    view.dispatch(view.state.tr.insertText(text, view.state.doc.content.size - 1));
  });

describe('长文档里打字合并 onChange', () => {
  it('短文档每个按键都同步发出', async () => {
    const { view, calls } = await mount('hi');
    type(view, 'a');
    type(view, 'b');
    expect(calls.length).toBe(2);
    expect(calls[1]).toContain('hiab');
  });

  it('长文档连续打字合并成一次，最后一次带着全部内容', async () => {
    const { view, calls } = await mount(BIG);
    type(view, 'a');
    type(view, 'b');
    type(view, 'c');
    expect(calls.length).toBe(0);
    await waitFor(() => expect(calls.length).toBe(1));
    expect(calls[0]).toContain(`${BIG}abc`);
  });

  it('按键处理前先补发，回车发送读到最新内容', async () => {
    const seen: string[] = [];
    const { view, calls } = await mount(BIG, (md) => seen.push(md));
    type(view, 'z');
    expect(calls.length).toBe(0);
    act(() => {
      view.someProp('handleKeyDown', (f) => f(view, new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    });
    expect(seen[0]).toContain(`${BIG}z`);
    expect(calls.length).toBe(1);
  });

  it('卸载时补发没发出去的变更', async () => {
    const { view, calls, unmount } = await mount(BIG);
    type(view, 'q');
    unmount();
    expect(calls.length).toBe(1);
    expect(calls[0]).toContain(`${BIG}q`);
  });
});

// @vitest-environment jsdom
// 新建项目弹窗的描述：和项目详情同一个富文本编辑器，粘贴文件先放上传占位，没传完不能创建。
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn(), upload: vi.fn() }));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
}));
vi.mock('../api', async (orig) => ({ ...((await orig()) as object), teamApi: api }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));

import { IssueCatalogProvider } from '../issues/catalog';
import { CreateProjectDialog } from '../projects/CreateProjectDialog';

type Ed = HTMLElement & { editor: { commands: { focus: (at: string) => void; insertContent: (t: string) => void }; getText: () => string } };

const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
for (const proto of [Range.prototype, Element.prototype] as unknown as Record<string, unknown>[]) {
  proto.getClientRects = () => [];
  proto.getBoundingClientRect = () => rect;
}

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.get.mockResolvedValue({ issues: [] });
  api.post.mockResolvedValue({ id: 'p9' });
});
afterEach(cleanup);

const create = () => screen.getByRole('button', { name: 'action.create' }) as HTMLButtonElement;
const open = () =>
  render(
    <IssueCatalogProvider spaceId="s1">
      <CreateProjectDialog open onOpenChange={() => {}} spaceId="s1" actors={[]} onCreated={() => {}} />
    </IssueCatalogProvider>,
  );
const paste = (target: Element, files: File[]) => {
  const event = new Event('paste', { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
  event.clipboardData = { files, types: ['Files'], getData: () => '' };
  act(() => {
    target.dispatchEvent(event);
  });
};

describe('CreateProjectDialog description', () => {
  it('is the rich editor: what is typed in it goes into the created project as Markdown', async () => {
    open();
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Chip' } });
    const ed = (await screen.findByLabelText('field.description')) as Ed;
    act(() => {
      ed.editor.commands.focus('end');
      ed.editor.commands.insertContent('<ul><li>one</li><li>two</li></ul>');
    });
    fireEvent.click(create());
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/projects', expect.objectContaining({ description: '- one\n- two' })));
  });

  it('a pasted file shows an upload placeholder, blocks creating until it is uploaded, then lands in the description', async () => {
    let finish: (b: unknown) => void = () => {};
    api.upload.mockReturnValue(new Promise((r) => (finish = r)));
    open();
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Chip' } });
    const ed = (await screen.findByLabelText('field.description')) as Ed;
    paste(ed, [new File(['x'], 'note.txt', { type: 'text/plain' })]);
    await waitFor(() => expect(document.querySelector('[data-upload-placeholder]')).toBeTruthy());
    await waitFor(() => expect(api.upload).toHaveBeenCalled());
    expect(api.upload.mock.calls[0][0]).toBe('s1');
    expect(create().disabled).toBe(true);
    await act(async () => finish({ id: 'b1', filename: 'note.txt', size_bytes: 1, content_type: 'text/plain' }));
    await waitFor(() => expect(create().disabled).toBe(false));
    fireEvent.click(create());
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/projects', expect.objectContaining({ description: '[note.txt](attachment://b1)' })),
    );
  });
});

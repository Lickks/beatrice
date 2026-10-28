// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { post, get, upload, toastSuccess } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), upload: vi.fn(), toastSuccess: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post, get, upload, patch: vi.fn() } }));
vi.mock('@/lib/toast', () => ({ toast: { success: toastSuccess, error: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: () => null }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => ({ confirmThree: vi.fn() }) }));
vi.mock('../../useTeamMe', () => ({ useTeamMe: () => ({ id: 'u1', username: 'alice', display_name: 'Alice' }) }));
vi.mock('../../workflows/useIssueStatuses', () => ({
  useIssueStatuses: () => ({ loaded: false, statuses: [], workflow: null, handlerLabel: () => '', handlerLabelFor: () => '' }),
}));
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    spaceId: 's1',
    statuses: [],
    labels: [{ id: 'l1', name: 'bug', color: '#f00' }],
    properties: [],
    members: [],
    employees: [
      { id: 'e0', name: 'Locked', avatar: '', owner_id: 'u2', archived_at: null, can_invoke: false },
      { id: 'e1', name: 'Eve', avatar: '', owner_id: 'u1', archived_at: null, can_invoke: true },
    ],
    squads: [],
    projects: [],
    loaded: true,
    refresh: () => {},
    status: () => undefined,
    actorName: (_t: string, id: string) => ({ e0: 'Locked', e1: 'Eve' })[id] ?? '',
  }),
}));

import { CreateIssueDialog } from '../CreateIssueDialog';
import { resetCreateFieldsForTest } from '../createFields';

beforeEach(() => {
  post.mockReset();
  get.mockReset();
  upload.mockReset();
  get.mockResolvedValue({ issues: [], total: 0 });
  post.mockResolvedValue({ id: 'i9', identifier: 'ACM-9' });
  localStorage.clear();
  resetCreateFieldsForTest();
});
afterEach(cleanup);

type Ed = HTMLElement & { editor: { commands: { clearContent: () => void } } };
const paste = (target: Element, files: File[]) => {
  const event = new Event('paste', { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
  event.clipboardData = { files, types: ['Files'], getData: () => '' };
  act(() => {
    target.dispatchEvent(event);
  });
};
const submit = () => screen.getByRole('button', { name: 'create.submit' }) as HTMLButtonElement;

describe('new issue dialog: pasted files in the description', () => {
  it('shows a placeholder, blocks creating until the upload finishes, then creates with the image as an inline attachment', async () => {
    let finish: (b: unknown) => void = () => {};
    upload.mockReturnValue(new Promise((r) => (finish = r)));
    render(<CreateIssueDialog spaceId="s1" open onOpenChange={() => {}} />);
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'T' } });
    const ed = (await screen.findByLabelText('create.descriptionPlaceholder')) as Ed;
    paste(ed, [new File(['x'], 'shot.png', { type: 'image/png' })]);
    await waitFor(() => expect(document.querySelector('[data-upload-placeholder]')).toBeTruthy());
    expect(submit().disabled).toBe(true);
    expect(screen.getByText('upload.blocked')).toBeTruthy();
    await act(async () => finish({ id: 'b1', filename: 'shot.png', size_bytes: 1, content_type: 'image/png' }));
    await waitFor(() => expect(submit().disabled).toBe(false));
    // 图在描述里，不进附件小条
    expect(document.querySelector('[data-draft-attachment="shot.png"]')).toBeNull();
    fireEvent.click(submit());
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        '/team/v1/spaces/s1/issues',
        expect.objectContaining({ description: '![shot.png](attachment://b1)', attachment_ids: [], inline_attachment_ids: ['b1'] }),
      ),
    );
  });

  it('an image deleted from the description is neither listed below nor attached; a pasted non-image goes to the strip', async () => {
    upload.mockResolvedValueOnce({ id: 'b1', filename: 'shot.png', size_bytes: 1, content_type: 'image/png' });
    upload.mockResolvedValueOnce({ id: 'b2', filename: 'a.zip', size_bytes: 1, content_type: 'application/zip' });
    render(<CreateIssueDialog spaceId="s1" open onOpenChange={() => {}} />);
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'T' } });
    const ed = (await screen.findByLabelText('create.descriptionPlaceholder')) as Ed;
    paste(ed, [new File(['x'], 'shot.png', { type: 'image/png' })]);
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(JSON.stringify((ed as unknown as { editor: { getJSON: () => unknown } }).editor.getJSON())).toContain('attachment://b1'));
    act(() => ed.editor.commands.clearContent());
    expect(document.querySelector('[data-draft-attachment="shot.png"]')).toBeNull();
    paste(ed, [new File(['x'], 'a.zip', { type: 'application/zip' })]);
    await waitFor(() => expect(document.querySelector('[data-draft-attachment="a.zip"]')).toBeTruthy());
    expect(document.querySelector('[data-upload-placeholder]')).toBeNull();
    fireEvent.click(submit());
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/team/v1/spaces/s1/issues', expect.objectContaining({ attachment_ids: ['b2'], inline_attachment_ids: [] })),
    );
  });
});

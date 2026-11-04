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
    actorAvatar: () => undefined,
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
import { issueDrafts } from '../draftStore';

// 编辑器聚焦会量光标位置，jsdom 没有布局
const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
for (const proto of [Range.prototype, Element.prototype] as unknown as Record<string, unknown>[]) {
  proto.getClientRects ??= () => [];
  proto.getBoundingClientRect ??= () => rect;
}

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
const typeInto = (label: string, text: string) => {
  const el = screen.getByLabelText(label) as HTMLElement & { editor: { commands: { insertContent: (t: string) => void } } };
  act(() => el.editor.commands.insertContent(text));
  return el;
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

  it('an image deleted from the description is neither listed below nor attached; a pasted non-image becomes a file card in the description', async () => {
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
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(JSON.stringify((ed as unknown as { editor: { getJSON: () => unknown } }).editor.getJSON())).toContain('"id":"b2"'));
    // 文件卡片在描述里，不进附件小条
    expect(document.querySelector('[data-draft-attachment="a.zip"]')).toBeNull();
    expect(document.querySelector('[data-upload-placeholder]')).toBeNull();
    fireEvent.click(submit());
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        '/team/v1/spaces/s1/issues',
        expect.objectContaining({ description: '[a.zip](attachment://b2)', attachment_ids: [], inline_attachment_ids: ['b2'] }),
      ),
    );
  });

  it('a draft restored with its attachments still binds the pasted image and the strip file to the new issue', async () => {
    issueDrafts.save('s1', {
      manual: {
        title: 'T',
        description: '![shot.png](attachment://b1)',
        status: 'todo',
        priority: 'none',
        assignee_type: null,
        assignee_id: null,
        project_id: null,
        parent_id: null,
        stage: null,
        start_date: null,
        due_date: null,
        label_ids: [],
      },
      files: [
        { id: 'b1', filename: 'shot.png', size_bytes: 1, content_type: 'image/png', embedded: true },
        { id: 'b3', filename: 'clip.txt', size_bytes: 1, content_type: 'text/plain' },
      ],
    });
    render(<CreateIssueDialog spaceId="s1" open onOpenChange={() => {}} />);
    await screen.findByLabelText('create.descriptionPlaceholder');
    await waitFor(() => expect(document.querySelector('[data-draft-attachment="clip.txt"]')).toBeTruthy());
    expect(document.querySelector('[data-draft-attachment="shot.png"]')).toBeNull();
    fireEvent.click(submit());
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        '/team/v1/spaces/s1/issues',
        expect.objectContaining({ attachment_ids: ['b3'], inline_attachment_ids: ['b1'] }),
      ),
    );
    issueDrafts.delete('s1');
  });
});

describe('new issue dialog: paperclip and outer-ring drop embed like paste', () => {
  const json = (el: Element) => JSON.stringify((el as unknown as { editor: { getJSON: () => unknown } }).editor.getJSON());
  const pickFile = (file: File) => fireEvent.change(screen.getByLabelText('attachment.add', { selector: 'input' }), { target: { files: [file] } });

  it('manual description: the paperclip puts the file card in the description and creates it as an inline attachment', async () => {
    upload.mockResolvedValue({ id: 'c1', filename: 'a.zip', size_bytes: 1, content_type: 'application/zip' });
    render(<CreateIssueDialog spaceId="s1" open onOpenChange={() => {}} />);
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'T' } });
    const ed = await screen.findByLabelText('create.descriptionPlaceholder');
    pickFile(new File(['x'], 'a.zip', { type: 'application/zip' }));
    await waitFor(() => expect(json(ed)).toContain('"id":"c1"'));
    expect(document.querySelector('[data-draft-attachment]')).toBeNull();
    fireEvent.click(submit());
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/team/v1/spaces/s1/issues', expect.objectContaining({ attachment_ids: [], inline_attachment_ids: ['c1'] })),
    );
  });

  it('agent prompt: a file dropped on the dialog (outside the editor) and the paperclip both land in the prompt', async () => {
    upload.mockResolvedValueOnce({ id: 'd1', filename: 'drop.png', size_bytes: 1, content_type: 'image/png' });
    upload.mockResolvedValueOnce({ id: 'd2', filename: 'clip.png', size_bytes: 1, content_type: 'image/png' });
    post.mockResolvedValue({ run_id: 'r1' });
    render(<CreateIssueDialog spaceId="s1" open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByText('quick.toAgent'));
    const ed = await screen.findByLabelText('quick.placeholder');
    typeInto('quick.placeholder', 'look');
    const zone = ed.closest('[role="dialog"]') as HTMLElement;
    const dataTransfer = { types: ['Files'], files: [new File(['x'], 'drop.png', { type: 'image/png' })] };
    fireEvent.dragEnter(zone, { dataTransfer });
    expect(zone.querySelector('[data-file-drop-overlay]')).toBeTruthy();
    fireEvent.drop(zone, { dataTransfer });
    await waitFor(() => expect(json(ed)).toContain('attachment://d1'));
    pickFile(new File(['x'], 'clip.png', { type: 'image/png' }));
    await waitFor(() => expect(json(ed)).toContain('attachment://d2'));
    expect(document.querySelector('[data-draft-attachment]')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'quick.submit' }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0][1].inline_attachment_ids.sort()).toEqual(['d1', 'd2']);
  });
});

describe('create with a digital employee: the prompt box is the same rich editor', () => {
  it('pasting an image puts a placeholder, blocks sending until it is uploaded, then sends it as an inline attachment', async () => {
    let finish: (b: unknown) => void = () => {};
    upload.mockReturnValue(new Promise((r) => (finish = r)));
    post.mockResolvedValue({ run_id: 'r1' });
    render(<CreateIssueDialog spaceId="s1" open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByText('quick.toAgent'));
    const ed = (await screen.findByLabelText('quick.placeholder')) as Ed;
    typeInto('quick.placeholder', 'look ');
    paste(ed, [new File(['x'], 'shot.png', { type: 'image/png' })]);
    await waitFor(() => expect(document.querySelector('[data-upload-placeholder]')).toBeTruthy());
    const send = () => screen.getByRole('button', { name: 'quick.submit' }) as HTMLButtonElement;
    expect(send().disabled).toBe(true);
    await act(async () => finish({ id: 'b1', filename: 'shot.png', size_bytes: 1, content_type: 'image/png' }));
    await waitFor(() => expect(send().disabled).toBe(false));
    // 图在那段话里，不进待提交附件小条
    expect(document.querySelector('[data-draft-attachment="shot.png"]')).toBeNull();
    fireEvent.click(send());
    await waitFor(() => expect(post).toHaveBeenCalled());
    const [path, body] = post.mock.calls[0];
    expect(path).toBe('/team/v1/spaces/s1/issues/quick-create');
    expect(body).toMatchObject({ employee_id: 'e1', prompt: expect.stringContaining('attachment://b1'), inline_attachment_ids: ['b1'] });
    expect(body.attachment_ids).toBeUndefined();
  });

  it('an image deleted from the prompt is not sent', async () => {
    upload.mockResolvedValueOnce({ id: 'b1', filename: 'shot.png', size_bytes: 1, content_type: 'image/png' });
    post.mockResolvedValue({ run_id: 'r1' });
    render(<CreateIssueDialog spaceId="s1" open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByText('quick.toAgent'));
    const ed = (await screen.findByLabelText('quick.placeholder')) as Ed;
    paste(ed, [new File(['x'], 'shot.png', { type: 'image/png' })]);
    await waitFor(() => expect(JSON.stringify((ed as unknown as { editor: { getJSON: () => unknown } }).editor.getJSON())).toContain('attachment://b1'));
    act(() => ed.editor.commands.clearContent());
    typeInto('quick.placeholder', 'just words');
    fireEvent.click(await screen.findByRole('button', { name: 'quick.submit' }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0][1].inline_attachment_ids).toBeUndefined();
  });

  it('@ opens the candidate list and picks a structured mention into the prompt', async () => {
    post.mockResolvedValue({ run_id: 'r1' });
    render(<CreateIssueDialog spaceId="s1" open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByText('quick.toAgent'));
    await screen.findByLabelText('quick.placeholder');
    typeInto('quick.placeholder', '@ev');
    const option = await screen.findByRole('option', { name: /Eve/ });
    fireEvent.mouseDown(option);
    await waitFor(() => expect(document.querySelector('[data-mention="employee"]')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'quick.submit' }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0][1].prompt).toContain('(mention://employee/e1)');
  });

  it('a finished task identifier turns into an issue mention', async () => {
    get.mockImplementation(async (path: string) =>
      path.startsWith('/team/v1/spaces/s1/issues?q=ACM-5') ? { issues: [{ id: 'i5', identifier: 'ACM-5' }] } : { issues: [], total: 0 },
    );
    render(<CreateIssueDialog spaceId="s1" open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByText('quick.toAgent'));
    const ed = await screen.findByLabelText('quick.placeholder');
    typeInto('quick.placeholder', 'follow up on ACM-5 ');
    await waitFor(() => expect(ed.querySelector('[data-mention="issue"]')).toBeTruthy());
  });
});

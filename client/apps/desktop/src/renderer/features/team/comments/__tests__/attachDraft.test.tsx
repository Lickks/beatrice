// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { post, get, upload } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), upload: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}|${Object.values(o).filter((v) => typeof v !== 'object').join('|')}` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post, get, upload, put: vi.fn(), del: vi.fn(), patch: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('../../issues/catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    spaceId: 's1',
    statuses: [],
    labels: [],
    properties: [],
    members: [],
    employees: [],
    squads: [],
    projects: [],
    loaded: true,
    me: { user_id: 'u1', role: 'member', username: 'alice', display_name: 'Alice' },
    refresh: () => {},
    status: () => undefined,
    actorName: () => '',
  }),
}));

import { ChatComposer } from '../../chat/ChatComposer';
import { CommentComposer } from '../../issues/detail/CommentComposer';
import type { UploadedBlob } from '../../issues/attachments';
import type { TeamIssue } from '../../issues/types';
import { commentDrafts, draftKeys, resetCommentDraftsForTest } from '../drafts';

const ISSUE = { id: 'i1', space_id: 's1', identifier: 'ACM-1' } as TeamIssue;
const KEY = draftKeys.new('s1', 'i1');
const blob = (id: string, filename: string): UploadedBlob => ({ id, filename, size_bytes: 3, content_type: 'image/png' });

function pasteFiles(target: Element, files: File[]) {
  const event = new Event('paste', { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
  event.clipboardData = { files, types: ['Files'], getData: () => '' };
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

beforeEach(() => {
  localStorage.clear();
  resetCommentDraftsForTest();
  post.mockReset();
  get.mockReset();
  upload.mockReset();
  get.mockResolvedValue([]);
  post.mockImplementation(async (path: string) => (path.endsWith('/trigger-preview') ? { employees: [], blocked: [] } : { id: 'new', trigger_outcomes: [] }));
});
afterEach(cleanup);

describe('comment draft attachments', () => {
  it('keeps uploaded attachments in the draft across a refresh and drops them once sent', () => {
    commentDrafts.setContent(KEY, 'hi');
    commentDrafts.addAttachments(KEY, [blob('b1', 'a.png')], commentDrafts.generation(KEY));
    resetCommentDraftsForTest();
    expect(commentDrafts.get(KEY).attachments.map((a) => a.id)).toEqual(['b1']);
    // 只有附件也算草稿
    commentDrafts.setContent(KEY, '');
    resetCommentDraftsForTest();
    expect(commentDrafts.get(KEY).attachments).toHaveLength(1);
    commentDrafts.removeAttachment(KEY, 'b1');
    resetCommentDraftsForTest();
    expect(commentDrafts.get(KEY).attachments).toEqual([]);
  });

  it('an upload that finishes after the draft was sent does not land in the next draft', () => {
    const generation = commentDrafts.generation(KEY);
    commentDrafts.setContent(KEY, 'x');
    commentDrafts.clear(KEY);
    commentDrafts.addAttachments(KEY, [blob('late', 'late.png')], generation);
    expect(commentDrafts.get(KEY).attachments).toEqual([]);
  });

  it('a pasted screenshot uploads into the draft, survives a remount, and goes out with the comment', async () => {
    upload.mockResolvedValue(blob('b9', 'shot.png'));
    const first = render(<CommentComposer issue={ISSUE} runs={[]} />);
    const box = screen.getByLabelText(/^comment\.placeholder/);
    const event = pasteFiles(box, [new File(['png'], 'shot.png', { type: 'image/png' })]);
    expect(event.defaultPrevented).toBe(true);
    await waitFor(() => expect(commentDrafts.get(KEY).attachments.map((a) => a.id)).toEqual(['b9']));
    expect(upload).toHaveBeenCalledWith('s1', expect.objectContaining({ filename: 'shot.png', contentType: 'image/png' }));
    expect(document.querySelector('[data-draft-attachment="shot.png"]')).toBeTruthy();

    first.unmount();
    resetCommentDraftsForTest();
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    expect(document.querySelector('[data-draft-attachment="shot.png"]')).toBeTruthy();
    const editor = screen.getByLabelText(/^comment\.placeholder/) as HTMLElement & { editor: { commands: { insertContent: (t: string) => void } } };
    act(() => editor.editor.commands.insertContent('see'));
    fireEvent.click(await screen.findByRole('button', { name: 'comment.send' }));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/team/v1/issues/i1/comments', expect.objectContaining({ content: 'see', attachment_ids: ['b9'] })),
    );
    await waitFor(() => expect(commentDrafts.get(KEY).attachments).toEqual([]));
  });

  it('a file dropped anywhere on the comment box uploads too, with a dashed overlay while dragging', async () => {
    upload.mockResolvedValue(blob('b2', 'notes.txt'));
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    const zone = document.querySelector(`[data-comment-draft="${KEY}"]`) as HTMLElement;
    const dataTransfer = { types: ['Files'], files: [new File(['x'], 'notes.txt', { type: 'text/plain' })] };
    fireEvent.dragEnter(zone, { dataTransfer });
    expect(zone.querySelector('[data-file-drop-overlay]')).toBeTruthy();
    fireEvent.drop(zone, { dataTransfer });
    expect(zone.querySelector('[data-file-drop-overlay]')).toBeNull();
    await waitFor(() => expect(commentDrafts.get(KEY).attachments.map((a) => a.id)).toEqual(['b2']));
  });
});

describe('chat composer paste', () => {
  const renderChat = (onAttachments: (v: UploadedBlob[]) => void, onChange = vi.fn()) =>
    render(
      <ChatComposer
        spaceId="s1"
        value=""
        onChange={onChange}
        attachments={[]}
        onAttachments={onAttachments}
        name="Eve"
        avatar=""
        employees={[]}
        disabled={false}
        running={false}
        sending={false}
        error={null}
        projects={[]}
        projectId={null}
        onProject={() => {}}
        onSend={() => {}}
        onStop={() => {}}
      />,
    );

  it('turns a paste longer than 4000 characters into pasted-text.txt (Multica paste-as-file)', async () => {
    upload.mockResolvedValue(blob('t1', 'pasted-text.txt'));
    const onAttachments = vi.fn();
    const onChange = vi.fn();
    renderChat(onAttachments, onChange);
    const input = screen.getByRole('textbox', { name: 'input.label' });
    fireEvent.paste(input, { clipboardData: { files: [], getData: () => 'short' } });
    expect(upload).not.toHaveBeenCalled();
    fireEvent.paste(input, { clipboardData: { files: [], getData: () => 'x'.repeat(4001) } });
    await waitFor(() => expect(onAttachments).toHaveBeenCalledWith([blob('t1', 'pasted-text.txt')]));
    expect(upload).toHaveBeenCalledWith('s1', expect.objectContaining({ filename: 'pasted-text.txt', contentType: 'text/plain' }));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('puts the long text back in the input when its upload fails', async () => {
    upload.mockRejectedValue(new Error('boom'));
    const onChange = vi.fn();
    renderChat(vi.fn(), onChange);
    fireEvent.paste(screen.getByRole('textbox', { name: 'input.label' }), { clipboardData: { files: [], getData: () => 'y'.repeat(4001) } });
    await waitFor(() => expect(onChange).toHaveBeenCalledWith('y'.repeat(4001)));
  });

  it('uploads pasted files', async () => {
    upload.mockResolvedValue(blob('p1', 'shot.png'));
    const onAttachments = vi.fn();
    renderChat(onAttachments);
    fireEvent.paste(screen.getByRole('textbox', { name: 'input.label' }), {
      clipboardData: { files: [new File(['png'], 'shot.png', { type: 'image/png' })], getData: () => '' },
    });
    await waitFor(() => expect(onAttachments).toHaveBeenCalledWith([blob('p1', 'shot.png')]));
  });
});

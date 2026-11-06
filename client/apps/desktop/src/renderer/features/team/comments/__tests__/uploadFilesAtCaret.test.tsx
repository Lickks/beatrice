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

import { CommentComposer } from '../../issues/detail/CommentComposer';
import type { UploadedBlob } from '../../issues/attachments';
import type { TeamIssue } from '../../issues/types';
import { commentDrafts, draftKeys, resetCommentDraftsForTest } from '../drafts';

const ISSUE = { id: 'i1', space_id: 's1', identifier: 'ACM-1' } as TeamIssue;
const KEY = draftKeys.new('s1', 'i1');

type Box = HTMLElement & {
  editor: { getJSON: () => unknown; commands: { insertContent: (t: string) => void; focus: (at?: string) => void; setTextSelection: (n: number) => void } };
};

const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
for (const proto of [Range.prototype, Element.prototype] as unknown as Record<string, unknown>[]) {
  proto.getClientRects = () => [];
  proto.getBoundingClientRect = () => rect;
}

beforeEach(() => {
  URL.createObjectURL = vi.fn(() => 'blob:x');
  URL.revokeObjectURL = vi.fn();
  localStorage.clear();
  resetCommentDraftsForTest();
  post.mockReset();
  get.mockReset();
  upload.mockReset();
  get.mockResolvedValue([]);
});
afterEach(cleanup);

const pick = (file: File) => fireEvent.change(screen.getByLabelText('attachment.add', { selector: 'input' }), { target: { files: [file] } });
const doc = (box: Box) => JSON.stringify(box.editor.getJSON());

describe('paperclip embeds at the caret (same as paste)', () => {
  it('never focused: the picked file goes after the existing text, and no pending strip appears', async () => {
    upload.mockResolvedValue({ id: 'f1', filename: 'notes.txt', size_bytes: 3, content_type: 'text/plain' } satisfies UploadedBlob);
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    const box = screen.getByLabelText(/^comment\.placeholder/) as Box;
    act(() => box.editor.commands.insertContent('hello'));
    pick(new File(['x'], 'notes.txt', { type: 'text/plain' }));
    await waitFor(() => expect(doc(box)).toContain('"fileCard"'));
    expect(doc(box).indexOf('hello')).toBeLessThan(doc(box).indexOf('notes.txt'));
    expect(document.querySelector('[data-draft-attachment]')).toBeNull();
    expect(commentDrafts.get(KEY).attachments).toEqual([{ id: 'f1', filename: 'notes.txt', size_bytes: 3, content_type: 'text/plain', embedded: true }]);
  });

  it('focused with the caret in the middle: the picked image lands at the caret', async () => {
    upload.mockResolvedValue({ id: 'g1', filename: 'mid.png', size_bytes: 3, content_type: 'image/png' } satisfies UploadedBlob);
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    const box = screen.getByLabelText(/^comment\.placeholder/) as Box;
    act(() => {
      box.editor.commands.insertContent('abcdef');
      box.editor.commands.focus();
    });
    // tiptap 的 focus 命令下一帧才真正聚焦
    await waitFor(() => expect(document.activeElement).toBe(box));
    act(() => box.editor.commands.setTextSelection(4));
    pick(new File(['x'], 'mid.png', { type: 'image/png' }));
    await waitFor(() => expect(doc(box)).toContain('attachment://g1'));
    const d = doc(box);
    expect(d.indexOf('abc')).toBeLessThan(d.indexOf('attachment://g1'));
    expect(d.indexOf('attachment://g1')).toBeLessThan(d.indexOf('def'));
  });
});

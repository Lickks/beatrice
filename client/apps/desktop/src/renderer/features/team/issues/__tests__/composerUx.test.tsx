// @vitest-environment jsdom
// 评论框：@项目、边打边转任务编号、悬停卡片。
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { post, get } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}|${Object.values(o).filter((v) => typeof v !== 'object').join('|')}` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post, get, patch: vi.fn(), del: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    spaceId: 's1',
    statuses: [],
    labels: [],
    properties: [],
    members: [{ user_id: 'u1', role: 'admin', username: 'alice', display_name: 'Alice' }],
    employees: [{ id: 'e1', name: 'Eve', avatar: '', owner_id: 'u1', archived_at: null, can_invoke: true }],
    squads: [],
    projects: [{ id: 'p1', title: 'Apollo', icon: '🚀' }],
    loaded: true,
    me: { user_id: 'u1', role: 'admin', username: 'alice', display_name: 'Alice' },
    refresh: () => {},
    status: () => undefined,
    actorName: (t: string, id: string) => (({ 'member:u1': 'Alice', 'employee:e1': 'Eve' }) as Record<string, string>)[`${t}:${id}`] ?? '',
  }),
}));

import { MentionChip, resetIssueChipCacheForTest } from '../../comments/MentionChip';
import { resetCommentDraftsForTest } from '../../comments/drafts';
import { CommentComposer } from '../detail/CommentComposer';
import { chipMentions, mentionMarkdown, parseMentions } from '../mentions';
import type { TeamIssue } from '../types';

const ISSUE = { id: 'i1', space_id: 's1', identifier: 'ACM-1' } as TeamIssue;

function typeInto(label: string, text: string): HTMLElement {
  const el = screen.getByLabelText(label) as HTMLElement & { editor: { commands: { insertContent: (t: string) => void } } };
  act(() => el.editor.commands.insertContent(text));
  return el;
}

// 编辑器聚焦会量光标位置，jsdom 没有布局
const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
for (const proto of [Range.prototype, Element.prototype] as unknown as Record<string, unknown>[]) {
  proto.getClientRects ??= () => [];
  proto.getBoundingClientRect ??= () => rect;
}

beforeEach(() => {
  localStorage.clear();
  resetCommentDraftsForTest();
  resetIssueChipCacheForTest();
  post.mockReset();
  get.mockReset();
  get.mockResolvedValue([]);
});
afterEach(cleanup);

describe('project mentions', () => {
  it('are structured links without @ and render as project chips', () => {
    const md = mentionMarkdown('project', 'p1', 'Apollo');
    expect(md).toBe('[Apollo](mention://project/p1)');
    expect(parseMentions(`see ${md}`)).toEqual([{ kind: 'project', id: 'p1', label: 'Apollo' }]);
    expect(chipMentions(md)).toBe('[Apollo](https://mention.beatrice.invalid/project/p1)');
    render(<MentionChip kind="project" id="p1" label="Old" />);
    expect(document.querySelector('[data-mention="project"]')?.textContent).toBe('🚀Apollo');
  });

  it('are offered in the @ list once you type, and insert a project mention', async () => {
    post.mockResolvedValue({ employees: [], blocked: [] });
    get.mockResolvedValue({ issues: [] });
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    const box = typeInto('comment.placeholder', 'see @apo');
    fireEvent.mouseDown(await screen.findByRole('option', { name: /Apollo/ }));
    await waitFor(() => expect(box.querySelector('[data-mention="project"]')).toBeTruthy());
  });
});

describe('issue identifiers turn into chips as you type', () => {
  it('replaces a finished identifier with an issue mention', async () => {
    post.mockResolvedValue({ employees: [], blocked: [] });
    get.mockImplementation(async (path: string) =>
      path.startsWith('/team/v1/spaces/s1/issues?q=ACM-5') ? { issues: [{ id: 'i5', identifier: 'ACM-5' }] } : null,
    );
    render(<CommentComposer issue={ISSUE} runs={[]} />);
    const box = typeInto('comment.placeholder', 'see ACM-5 ');
    typeInto('comment.placeholder', 'and OTHER-2 ');
    await waitFor(() => expect(box.querySelector('[data-mention="issue"]')).toBeTruthy());
    // 别的前缀不查
    expect(get.mock.calls.some(([p]) => String(p).includes('OTHER-2'))).toBe(false);
    expect(box.textContent).toContain('OTHER-2');
  });
});

describe('hover cards', () => {
  it('opens an issue card after hovering the chip', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      get.mockImplementation(async (path: string) =>
        path === '/team/v1/issues/i2'
          ? { id: 'i2', identifier: 'ACM-2', title: 'Fix the thing', status: 'todo', status_category: 'unstarted', priority: 'high', description: 'Long **story**', assignee_type: 'employee', assignee_id: 'e1', project_id: 'p1', due_date: null }
          : [],
      );
      render(<MentionChip kind="issue" id="i2" label="ACM-2" />);
      fireEvent.mouseEnter(document.querySelector('[data-mention="issue"]')!.parentElement!);
      await act(async () => {
        vi.advanceTimersByTime(600);
      });
      const card = await screen.findByRole('dialog', { name: 'ACM-2' });
      await waitFor(() => expect(card.querySelector('[data-hover-card="issue"]')?.textContent).toContain('Fix the thing'));
      expect(card.textContent).toContain('Eve');
      expect(card.textContent).toContain('Apollo');
      expect(card.textContent).toContain('Long story');
    } finally {
      vi.useRealTimers();
    }
  });
});

// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { post, get } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }));

vi.mock('react-virtuoso', () => import('../../../../../test/vitest/react-virtuoso-stub'));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}|${Object.values(o).filter((v) => typeof v !== 'object').join('|')}` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post, get, del: vi.fn(), patch: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => null }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    actorAvatar: () => undefined,
    spaceId: 's1',
    statuses: [],
    labels: [],
    properties: [],
    members: [{ user_id: 'u1', role: 'member', username: 'alice', display_name: 'Alice' }],
    employees: [{ id: 'e1', name: 'Eve', avatar: '', owner_id: 'u1', archived_at: null, can_invoke: true }],
    squads: [],
    projects: [],
    loaded: true,
    me: { user_id: 'u1', role: 'member', username: 'alice', display_name: 'Alice' },
    refresh: () => {},
    status: () => undefined,
    actorName: () => 'Alice',
  }),
}));

import { Timeline } from '../detail/Timeline';
import { DeferredTimelineReply } from '../detail/DeferredTimelineReply';
import { timelineMatches } from '../detail/IssueFind';
import { CommentFocusContext } from '../detail/commentFocus';
import { jumpToTimelineComment, registerTimelineNav } from '../detail/timelineNav';
import type { TimelineCommentMatch } from '../../query/issueDetail';
import type { TeamComment, TeamIssue, TeamRun, TimelineEntry } from '../types';

const ISSUE = { id: 'i1', space_id: 's1', identifier: 'ACM-1' } as TeamIssue;

function comment(id: string): TimelineEntry {
  const base: TeamComment = {
    id, issue_id: 'i1', space_id: 's1', author_type: 'member', author_id: 'u1', content: `body ${id}`, type: 'comment',
    parent_id: null, thread_root_id: id, resolved_at: null, resolved_by_type: null, resolved_by_id: null, conclusion_comment_id: null,
    source_run_id: null, revision: 1, deleted_at: null, created_at: '2026-10-24T10:00:00Z', updated_at: '2026-10-24T10:00:00Z',
    reactions: [], attachments: [], quick_action_id: null,
  } as TeamComment;
  return { ...base, type: 'comment', comment_type: 'comment' } as TimelineEntry;
}

const entries = [comment('a'), comment('b'), comment('c')];
const props = { issue: ISSUE, entries, runs: [], supplements: {}, onChanged: () => {} };

beforeEach(() => {
  post.mockReset().mockResolvedValue({});
  get.mockReset().mockResolvedValue([]);
});
afterEach(cleanup);

describe('Timeline render modes', () => {
  it('renders through Virtuoso (role=feed list, one item per thread) once the scroll container is known', () => {
    const scroller = document.createElement('div');
    render(<Timeline {...props} scroller={scroller} />);
    expect(document.querySelector('[data-virtuoso-stub]')).toBeTruthy();
    expect(document.querySelector('[role="feed"]')).toBeTruthy();
    expect([...document.querySelectorAll('[data-thread]')].map((e) => (e as HTMLElement).dataset.thread)).toEqual(['a', 'b', 'c']);
  });

  it('keeps the virtual list when locating a comment', () => {
    const scroller = document.createElement('div');
    render(
      <CommentFocusContext.Provider value={{ target: 'b', highlighted: null }}>
        <Timeline {...props} scroller={scroller} />
      </CommentFocusContext.Provider>,
    );
    expect(document.querySelector('[data-virtuoso-stub]')).toBeTruthy();
    expect(document.querySelector('[role="feed"]')).toBeTruthy();
    expect(document.querySelectorAll('[data-thread]')).toHaveLength(3);
  });

  it('shows a skeleton until the scroll container exists, and renders flat without one', () => {
    const { unmount } = render(<Timeline {...props} scroller={null} />);
    expect(document.querySelector('[data-thread]')).toBeNull();
    unmount();
    render(<Timeline {...props} />);
    expect(document.querySelectorAll('[data-thread]')).toHaveLength(3);
  });

  it('does not mount an offscreen reply body in a long thread until the reader lands on it', () => {
    vi.stubGlobal('IntersectionObserver', class {
      observe() {}
      disconnect() {}
    });
    try {
      const scroller = document.createElement('div');
      const root = comment('root');
      const replies = Array.from({ length: 30 }, (_, index): TimelineEntry => ({
        ...comment(`reply-${index}`) as TeamComment,
        type: 'comment',
        comment_type: 'comment',
        parent_id: 'root',
        thread_root_id: 'root',
      }));
      const view = (target: string | null) => (
        <CommentFocusContext.Provider value={{ target, highlighted: null }}>
          <Timeline {...props} entries={[root, ...replies]} scroller={scroller} />
        </CommentFocusContext.Provider>
      );
      const result = render(view(null));
      expect(document.querySelectorAll('[data-reply-anchor]')).toHaveLength(replies.length);
      expect(document.querySelector('[data-comment-content="reply-17"]')).toBeNull();
      result.rerender(view('reply-17'));
      expect(document.querySelector('[data-comment-content="reply-17"]')?.textContent).toBe('body reply-17');
      expect(document.querySelector('[data-comment-content="reply-0"]')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('defers a short list of long replies and restores a measured height after remount', () => {
    vi.stubGlobal('IntersectionObserver', class {
      observe() {}
      disconnect() {}
    });
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, 0, 500, this.dataset.replyAnchor === 'long-reply-11' ? 386 : 50);
    });
    try {
      const scroller = document.createElement('div');
      const root = comment('long-root');
      const replies = Array.from({ length: 12 }, (_, index): TimelineEntry => ({
        ...comment(`long-reply-${index}`) as TeamComment,
        type: 'comment',
        comment_type: 'comment',
        parent_id: 'long-root',
        thread_root_id: 'long-root',
        content: 'a'.repeat(2_000),
      }));
      const view = (target: string | null, entries = [root, ...replies]) => (
        <CommentFocusContext.Provider value={{ target, highlighted: null }}>
          <Timeline {...props} entries={entries} scroller={scroller} />
        </CommentFocusContext.Provider>
      );
      const first = render(view('long-reply-11'));
      expect(document.querySelectorAll('[data-reply-anchor] [data-comment-content]')).toHaveLength(1);
      first.unmount();

      const remounted = render(view(null));
      const placeholder = () => document.querySelector<HTMLElement>('[data-reply-anchor="long-reply-11"]')!;
      expect(placeholder().style.height).toBe('386px');
      expect(document.querySelectorAll('[data-reply-anchor] [data-comment-content]')).toHaveLength(0);
      const edited = { ...replies[11], revision: 2 } as TimelineEntry;
      remounted.rerender(view(null, [root, ...replies.slice(0, -1), edited]));
      expect(placeholder().style.height).toBe('240px');
    } finally {
      rect.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('renders actual viewport rows before the buffer and resamples after rows shrink', () => {
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    const request = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.set(++nextFrame, callback);
      return nextFrame;
    });
    const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => { frames.delete(id); });
    const step = () => act(() => {
      const pending = [...frames.values()];
      frames.clear();
      pending.forEach((callback) => callback(0));
    });
    vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
    const scroller = document.createElement('div');
    document.body.append(scroller);
    scroller.getBoundingClientRect = () => new DOMRect(0, 0, 500, 240);
    try {
      const view = render(<>{Array.from({ length: 30 }, (_, i) => (
        <DeferredTimelineReply key={i} id={`geometry-${i}`} revision={1} targeted={false} scroller={scroller} virtualize>
          <div data-testid={`body-${i}`} />
        </DeferredTimelineReply>
      ))}</>, { container: scroller });
      const rows = [...scroller.querySelectorAll<HTMLElement>('[data-reply-anchor]')];
      let offset = 0;
      const height = (row: HTMLElement) => row.firstElementChild ? 120 : Number.parseFloat(row.style.height);
      rows.forEach((row, i) => {
        row.getBoundingClientRect = () => new DOMRect(
          0, rows.slice(0, i).reduce((top, item) => top + height(item), -offset), 500, height(row),
        );
      });
      step();
      step();
      expect(screen.queryByTestId('body-0')).toBeTruthy();
      expect(screen.queryByTestId('body-1')).toBeTruthy();
      expect(screen.queryByTestId('body-20')).toBeNull();
      offset = 4_000;
      scroller.dispatchEvent(new Event('scroll'));
      step();
      step();
      const visible = rows.filter((row) => {
        const rect = row.getBoundingClientRect();
        return rect.top < 240 && rect.bottom > 0;
      });
      expect(visible.every((row) => row.firstElementChild)).toBe(true);
      view.unmount();
      expect(frames.size).toBe(0);
    } finally {
      cleanup();
      scroller.remove();
      request.mockRestore();
      cancel.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('keeps an open reply editor when new content first makes the thread virtual', () => {
    let frame: FrameRequestCallback | undefined;
    const request = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frame = callback;
      return 1;
    });
    const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => { frame = undefined; });
    const scroller = document.createElement('div');
    document.body.append(scroller);
    scroller.getBoundingClientRect = () => new DOMRect(0, 0, 500, 240);
    const view = (virtualize: boolean) => (
      <>
        <DeferredTimelineReply id="live-editor" revision={1} targeted={false} scroller={scroller} virtualize={virtualize}>
          <div contentEditable suppressContentEditableWarning data-testid="reply-editor" />
        </DeferredTimelineReply>
        <DeferredTimelineReply id="live-neighbor" revision={1} targeted={false} scroller={scroller} virtualize={virtualize}>
          <div data-testid="other-reply" />
        </DeferredTimelineReply>
      </>
    );
    try {
      const reply = render(view(false), { container: scroller });
      const editor = screen.getByTestId('reply-editor');
      editor.textContent = 'draft reply';
      editor.focus();
      scroller.querySelectorAll<HTMLElement>('[data-reply-anchor]').forEach((node) => {
        node.getBoundingClientRect = () => new DOMRect(0, -2_000, 500, 120);
      });
      reply.rerender(view(true));
      expect(frame).toBeDefined();
      act(() => frame?.(0));
      expect(screen.queryByTestId('other-reply')).toBeNull();
      expect(screen.getByTestId('reply-editor')).toBe(editor);
      expect(editor.textContent).toBe('draft reply');
    } finally {
      cleanup();
      scroller.remove();
      request.mockRestore();
      cancel.mockRestore();
    }
  });
});

describe('timeline find', () => {
  it('restores a long reply after find and keeps manual and deep-link expansion', () => {
    const root = comment('root');
    const reply = {
      ...comment('reply'), parent_id: 'root', thread_root_id: 'root', content: 'Long reply\n'.repeat(30),
    } as TimelineEntry;
    const timeline = [root, reply];
    const view = (target: string | null, searchTarget: string | null = null) => (
      <CommentFocusContext.Provider value={{ target, searchTarget, highlighted: null }}>
        <Timeline {...props} entries={timeline} />
      </CommentFocusContext.Provider>
    );
    const preview = () => document.querySelector('[data-comment-preview="reply"]');
    const content = () => document.querySelector('[data-comment-content="reply"]');

    const result = render(view(null));
    expect(preview()).not.toBeNull();
    result.rerender(view(null, 'reply'));
    expect(content()).not.toBeNull();
    result.rerender(view(null));
    expect(preview()).not.toBeNull();
    expect(content()).toBeNull();

    fireEvent.click(preview()!);
    result.rerender(view(null, 'reply'));
    result.rerender(view(null));
    expect(content()).not.toBeNull();

    fireEvent.click(screen.getByText('comment.collapseComment'));
    expect(preview()).not.toBeNull();
    result.rerender(view('reply'));
    expect(content()).not.toBeNull();
    fireEvent.click(screen.getByText('comment.collapseComment'));
    result.rerender(view('reply', 'reply'));
    expect(content()).not.toBeNull();
    result.rerender(view('reply'));
    expect(preview()).not.toBeNull();
    expect(content()).toBeNull();

    result.rerender(view(null));
    result.rerender(view('reply'));
    result.rerender(view(null));
    expect(content()).not.toBeNull();
  });

  const match = (id: string): TimelineCommentMatch => ({
    id, content: 'found', thread_root_id: 'root', thread_created_at: '2026-10-24T10:00:00Z',
    thread_resolved: true, conclusion_comment_id: 'conclusion', thread_is_quick_action: false,
  });
  const run = {
    id: 'r1', employee_id: 'e1', employee_name: 'Eve', status: 'completed', trigger_comment_id: null,
    timeline_output: 'Found **again found**', created_at: '2026-10-24T10:05:00Z',
  } as TeamRun;
  const comments = [match('root'), match('hidden'), match('conclusion')];

  it('counts hidden resolved replies while respecting manually folded threads', () => {
    const ids = (collapsed: string[], expanded: string[]) =>
      timelineMatches(comments, [], [run], collapsed, expanded, 'found').map(({ id, count }) => [id, count]);
    expect(ids([], [])).toEqual([['root', 1], ['hidden', 1], ['conclusion', 1], ['r1', 2]]);
    expect(ids(['root'], [])).toEqual([['r1', 2]]);
    expect(ids([], ['root'])).toEqual([['root', 1], ['hidden', 1], ['conclusion', 1], ['r1', 2]]);
    const summaryOnly = { ...match('hidden'), conclusion_comment_id: null };
    expect(timelineMatches([summaryOnly], [], [], [], [], 'found')).toMatchObject([{ id: 'hidden', count: 1 }]);
  });

  it('renders searchable output only when the run has no comment', () => {
    const linked = { ...comment('reply'), source_run_id: 'r2' } as TimelineEntry;
    const r2 = { ...run, id: 'r2', timeline_output: 'Found twice' };
    const scroller = document.createElement('div');
    render(<Timeline {...props} entries={[linked]} scroller={scroller} runs={[run, r2]} />);
    expect(document.querySelector('[data-run-output="r1"]')?.textContent).toBe('Found **again found**');
    expect(document.querySelector('[data-run-output="r2"]')).toBeNull();
    expect(timelineMatches([], [linked], [run, r2], [], [], 'found').map(({ id }) => id)).toEqual(['r1']);
  });

  it('counts escaped punctuation and entities without spanning formatting boundaries', () => {
    const input = { ...match('root'), content: 'a\\*b and tea &amp; milk. Plain **bold**.' };
    expect(timelineMatches([input], [], [], [], [], 'a*b')[0]?.count).toBe(1);
    expect(timelineMatches([input], [], [], [], [], 'tea & milk')[0]?.count).toBe(1);
    expect(timelineMatches([input], [], [], [], [], 'plain bold')).toHaveLength(0);
  });
});

describe('timelineNav', () => {
  it('routes a minimap jump to the Timeline registered for that issue, and drops it on cleanup', () => {
    const jump = vi.fn();
    const off = registerTimelineNav('i1', { comment: jump, run: () => false });
    jumpToTimelineComment('i1', 'c');
    jumpToTimelineComment('other', 'c');
    expect(jump).toHaveBeenCalledTimes(1);
    expect(jump).toHaveBeenCalledWith('c');
    off();
    jumpToTimelineComment('i1', 'c');
    expect(jump).toHaveBeenCalledTimes(1);
  });

  it('routes a mount-only lookup only to the specified active view of the issue', () => {
    const main = document.createElement('div');
    const peek = document.createElement('div');
    const mainJump = vi.fn();
    const peekJump = vi.fn();
    const offMain = registerTimelineNav('i1', { comment: mainJump, run: () => false }, main);
    const offPeek = registerTimelineNav('i1', { comment: peekJump, run: () => false }, peek);
    try {
      jumpToTimelineComment('i1', 'target', main, true);
      expect(mainJump).toHaveBeenCalledExactlyOnceWith('target', true);
      expect(peekJump).not.toHaveBeenCalled();
      jumpToTimelineComment('other', 'target', main);
      expect(mainJump).toHaveBeenCalledTimes(1);
    } finally {
      offMain();
      offPeek();
    }
  });
});

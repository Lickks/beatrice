// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() }));
const confirm = vi.hoisted(() => vi.fn(async () => true));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm }),
  useOptionalConfirmDialog: () => ({ confirm }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('../../nav', async (orig) => ({ ...(await orig<typeof import('../../nav')>()), useTeamSpaceId: () => 's1' }));
vi.mock('../../api', async (orig) => ({ ...(await orig<typeof import('../../api')>()), teamApi: api }));

import { ChatPage } from '../../pages/ChatPage';
import { groupChats, pickStage, type TeamChat } from '../model';

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const chat = (id: string, extra: Partial<TeamChat> = {}): TeamChat => ({
  id, space_id: 's1', employee_id: 'e1', employee_name: 'Eve', employee_avatar: '', employee_archived: false,
  can_invoke: true, user_id: 'u1', title: `Chat ${id}`, project_id: null, status: 'active', pinned: false,
  pinned_at: null, has_unread: false, unread_count: 0, last_message: null, created_at: '2026-10-01T00:00:00Z',
  updated_at: '2026-10-01T00:00:00Z', ...extra,
});
const emp = { id: 'e1', name: 'Eve', avatar: '', can_invoke: true, archived_at: null, starters: [] as { label: string; prompt: string }[] };
const msg = (id: string, role: 'user' | 'assistant', content: string, runId: string | null, extra = {}) => ({
  id, chat_id: 'c1', role, content, run_id: runId, failure_reason: null, elapsed_ms: null,
  created_at: '2026-10-01T00:00:00Z', attachments: [], ...extra,
});

let routes: Record<string, unknown>;
function serve(extra: Record<string, unknown>) {
  routes = {
    '/team/v1/spaces/s1/employees?include_archived=true': [emp],
    '/team/v1/spaces/s1/projects': [{ id: 'p1', title: 'Chip' }],
    '/team/v1/spaces/s1/chats?status=all': [],
    ...extra,
  };
  api.get.mockImplementation(async (path: string) => {
    if (path in routes) return routes[path];
    if (path.startsWith('/team/v1/runs/')) return [];
    throw new Error(`unexpected ${path}`);
  });
}

let location = '';
function Where() {
  const loc = useLocation();
  location = loc.pathname + loc.search;
  return null;
}

function renderAt(url: string) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/team/:spaceId/chat" element={<><ChatPage /><Where /></>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  Element.prototype.scrollIntoView ??= () => {};
  for (const fn of Object.values(api)) fn.mockReset();
  confirm.mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('chat model', () => {
  it('groups pinned first, then recent, archived separately', () => {
    const g = groupChats([
      chat('a', { updated_at: '2026-10-02' }),
      chat('b', { pinned: true, pinned_at: '2026-10-01' }),
      chat('c', { status: 'archived' }),
      chat('d', { updated_at: '2026-10-03' }),
    ]);
    expect(g.pinned.map((c) => c.id)).toEqual(['b']);
    expect(g.recent.map((c) => c.id)).toEqual(['d', 'a']);
    expect(g.archived.map((c) => c.id)).toEqual(['c']);
  });

  it('picks the running stage from status and the latest run message', () => {
    expect(pickStage('queued', []).stage).toBe('queued');
    expect(pickStage('deferred', []).stage).toBe('retrying');
    expect(pickStage('dispatched', []).stage).toBe('starting');
    const m = (type: string, tool: string | null = null) => ({ run_id: 'r', seq: 1, type, tool, call_id: null, content: null, input: null, output: null });
    expect(pickStage('running', [m('tool_use', 'Bash'), m('tool_result')])).toEqual({ stage: 'thinking', tool: 'command', toolName: 'Bash' });
    expect(pickStage('running', [m('text')]).stage).toBe('typing');
  });
});

describe('ChatPage', () => {
  it('starts a new chat lazily: starters only fill the input, the first send creates the chat then sends', async () => {
    serve({});
    api.post.mockImplementation(async (path: string) => {
      if (path === '/team/v1/spaces/s1/chats') return chat('c9', { title: '' });
      if (path === '/team/v1/chats/c9/messages') return { message: msg('m1', 'user', 'x', 'r1'), run_id: 'r1', queued: false };
      throw new Error(`unexpected post ${path}`);
    });
    renderAt('/team/s1/chat?employee=e1');
    const starter = await screen.findByRole('button', { name: 'starters.capabilities.label' });
    fireEvent.click(starter);
    const input = screen.getByRole('textbox', { name: 'input.label' }) as HTMLTextAreaElement;
    expect(input.value).toBe('starters.capabilities.prompt');
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'input.send' }));
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/team/v1/chats/c9/messages', {
        content: 'starters.capabilities.prompt',
        attachment_ids: [],
      }),
    );
    expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/chats', { employee_id: 'e1', project_id: null });
    await waitFor(() => expect(location).toBe('/team/s1/chat?session=c9&employee=e1'));
  });

  it('lists chats, opens one, and stopping an unstarted turn puts its text back in the input', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=all': [chat('c1'), chat('c2', { pinned: true, pinned_at: '2026-10-01' }), chat('c3', { status: 'archived' })],
      '/team/v1/chats/c1/messages?limit=50': { messages: [msg('m1', 'user', 'please do it', 'r1')], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: 'r1', status: 'queued', queued: [] },
    });
    api.post.mockImplementation(async (path: string) => {
      if (path === '/team/v1/runs/r1/cancel') {
        routes['/team/v1/chats/c1/messages?limit=50'] = { messages: [], has_more: false, next_cursor: null };
        routes['/team/v1/chats/c1/pending'] = { run_id: null, status: null, queued: [] };
        return {};
      }
      throw new Error(`unexpected post ${path}`);
    });
    renderAt('/team/s1/chat?session=c1');
    expect(await screen.findByText('please do it')).toBeTruthy();
    expect(screen.getByText('list.pinnedGroup')).toBeTruthy();
    expect(screen.queryByText('Chat c3')).toBeNull(); // 已归档收在底部入口
    expect(screen.getByRole('button', { name: /list.archived/ })).toBeTruthy();
    const status = screen.getByRole('status', { name: 'status.label' });
    expect(within(status).getByText('stage.queued')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'input.stop' }));
    await waitFor(() => expect((screen.getByRole('textbox', { name: 'input.label' }) as HTMLTextAreaElement).value).toBe('please do it'));
    expect(api.post).toHaveBeenCalledWith('/team/v1/runs/r1/cancel');
  });

  it('shows banners and disables sending for archived chats or employees', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=all': [chat('c1', { status: 'archived' })],
      '/team/v1/chats/c1/messages?limit=50': { messages: [], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    renderAt('/team/s1/chat?session=c1');
    expect(await screen.findByText('banner.archived')).toBeTruthy();
    expect((screen.getByRole('textbox', { name: 'input.label' }) as HTMLTextAreaElement).disabled).toBe(true);
  });

  it('queued follow-ups can be moved back to the input', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=all': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': { messages: [msg('m1', 'user', 'first', 'r1')], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': {
        run_id: 'r1', status: 'running', queued: [{ run_id: 'r2', status: 'queued', created_at: '', message_id: 'm2', content: 'second' }],
      },
    });
    api.del.mockResolvedValue({ cancelled: [{ run_id: 'r2', content: 'second' }] });
    renderAt('/team/s1/chat?session=c1');
    fireEvent.click(await screen.findByRole('button', { name: 'queue.edit' }));
    await waitFor(() => expect((screen.getByRole('textbox', { name: 'input.label' }) as HTMLTextAreaElement).value).toBe('second'));
    expect(api.del).toHaveBeenCalledWith('/team/v1/chats/c1/queued?run_id=r2');
  });

  it('sends with Enter in an existing chat', async () => {
    serve({
      '/team/v1/spaces/s1/chats?status=all': [chat('c1')],
      '/team/v1/chats/c1/messages?limit=50': { messages: [], has_more: false, next_cursor: null },
      '/team/v1/chats/c1/pending': { run_id: null, status: null, queued: [] },
    });
    api.post.mockResolvedValue({ message: msg('m1', 'user', 'hi', 'r1'), run_id: 'r1', queued: false });
    renderAt('/team/s1/chat?session=c1');
    const input = (await screen.findByRole('textbox', { name: 'input.label' })) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'hi' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/chats/c1/messages', { content: 'hi', attachment_ids: [] }));
    expect(location).toBe('/team/s1/chat?session=c1');
  });
});

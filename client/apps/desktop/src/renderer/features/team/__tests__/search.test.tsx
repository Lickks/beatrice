// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn() }));
const nav = vi.hoisted(() => vi.fn());
const auth = vi.hoisted(() => ({ user: { id: 'awb:alice' } as { id: string } | null }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('react-router-dom', async (orig) => ({ ...(await orig<typeof import('react-router-dom')>()), useNavigate: () => nav }));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => auth }));
const theme = vi.hoisted(() => ({ theme: 'light', setTheme: vi.fn() }));
vi.mock('@/hooks/useTheme', () => ({ useTheme: () => theme }));

import { Settings } from 'lucide-react';

import { teamQueryClient } from '../query/client';
import { rememberIssue } from '../search/recentIssues';
import { matchesRow, partitionResults, splitHighlight, TeamSearch } from '../search/TeamSearch';
import { useTeamMe } from '../useTeamMe';

const RESULT = {
  issues: [
    { id: 'i2', identifier: 'ACM-2', title: 'login new', status_category: 'started', matched_comment_snippet: 'the login page' },
    { id: 'i1', identifier: 'ACM-1', title: 'login old', status_category: 'done' },
    { id: 'i3', identifier: 'ACM-3', title: 'login dup', status_category: 'closed' },
  ],
  projects: [
    { id: 'p1', title: 'Login revamp', icon: '', status: 'planned' },
    { id: 'p2', title: 'Login v0', icon: '', status: 'cancelled' },
  ],
};
const PAGES = [{ page: 'settings', label: 'settings', icon: Settings }];

beforeEach(() => {
  api.get.mockReset();
  nav.mockReset();
  theme.setTheme.mockReset();
  localStorage.clear();
  teamQueryClient.clear();
});
afterEach(cleanup);

const open = async () => {
  render(<MemoryRouter><TeamSearch spaceId="s1" pages={PAGES} /></MemoryRouter>);
  act(() => {
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true });
  });
  return screen.findByRole('combobox');
};
const options = () => screen.getAllByRole('option').map((o) => o.textContent);

describe('TeamSearch', () => {
  it('matches page / command labels anywhere but aliases only by prefix', () => {
    expect(matchesRow('Settings', ['config'], 'tin')).toBe(true);
    expect(matchesRow('Inbox', ['notifications'], 'not')).toBe(true);
    expect(matchesRow('Inbox', ['notifications'], 'tif')).toBe(false);
  });

  it('puts live projects, then live issues, then one cancelled group; exact hits stay live', () => {
    const parts = partitionResults(RESULT, 'login');
    expect(parts.projects.map((p) => p.id)).toEqual(['p1']);
    expect(parts.issues.map((i) => i.id)).toEqual(['i2', 'i1']);
    expect([...parts.cancelledProjects, ...parts.cancelledIssues].map((x) => x.id)).toEqual(['p2', 'i3']);
    expect(partitionResults(RESULT, 'ACM-3').issues.map((i) => i.id)).toContain('i3');
  });

  it('opens with Ctrl+K, lists results in Multica order, moves with arrows and jumps on Enter', async () => {
    api.get.mockResolvedValue(RESULT);
    const input = await open();
    fireEvent.change(input, { target: { value: 'login' } });
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/team/v1/spaces/s1/search?q=login'));
    await screen.findByRole('option', { name: /Login revamp/ });
    expect(options()).toEqual(['Login revampstatus.planned', 'ACM-2login newthe login page', 'ACM-1login old', 'Login v0status.cancelled', 'ACM-3login dup']);
    expect(screen.getByText('search.groups.cancelled')).toBeTruthy();
    expect(screen.getAllByRole('option')[0].getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(nav).toHaveBeenCalledWith('/team/s1/issues/i2');
    await waitFor(() => expect(screen.queryByRole('combobox')).toBeNull());
  });

  it('a failed search says so instead of "no results"', async () => {
    api.get.mockRejectedValue(new Error('offline'));
    const input = await open();
    fireEvent.change(input, { target: { value: 'login' } });
    await screen.findByText('search.failed');
    expect(screen.queryByText('search.empty')).toBeNull();
  });

  it('Ctrl+N / Ctrl+J 往下、Ctrl+P / Ctrl+K 往上移动高亮（照 Multica 的 cmdk 键位）', async () => {
    api.get.mockResolvedValue(RESULT);
    const input = await open();
    fireEvent.change(input, { target: { value: 'login' } });
    await screen.findByRole('option', { name: /Login revamp/ });
    const selected = () => screen.getAllByRole('option').findIndex((o) => o.getAttribute('aria-selected') === 'true');
    fireEvent.keyDown(input, { key: 'n', ctrlKey: true });
    expect(selected()).toBe(1);
    fireEvent.keyDown(input, { key: 'j', ctrlKey: true });
    expect(selected()).toBe(2);
    fireEvent.keyDown(input, { key: 'p', ctrlKey: true });
    fireEvent.keyDown(input, { key: 'k', ctrlKey: true });
    expect(selected()).toBe(0);
    fireEvent.keyDown(input, { key: 'p', ctrlKey: true });
    expect(selected()).toBe(4);
  });

  it('splits the hit words for highlighting, whole query first then each word', () => {
    expect(splitHighlight('abc', ' ')).toEqual([{ text: 'abc', hit: false }]);
    expect(splitHighlight('Fix Login page', 'login')).toEqual([
      { text: 'Fix ', hit: false }, { text: 'Login', hit: true }, { text: ' page', hit: false },
    ]);
    expect(splitHighlight('fix the page', 'page fix').filter((p) => p.hit).map((p) => p.text)).toEqual(['fix', 'page']);
    expect(splitHighlight('a.b (c)', 'a.b').filter((p) => p.hit).map((p) => p.text)).toEqual(['a.b']);
  });

  it('marks hit words, shows snippet icons and the assignee face on issue rows', async () => {
    api.get.mockResolvedValue({
      issues: [{ id: 'i2', identifier: 'ACM-2', title: 'login new', status_category: 'started', assignee_type: 'employee', assignee_id: 'e1',
        matched_description_snippet: 'the login page', matched_comment_snippet: 'a login comment' }],
      projects: [],
    });
    const input = await open();
    fireEvent.change(input, { target: { value: 'login' } });
    const row = await screen.findByRole('option', { name: /a login comment/ });
    expect([...row.querySelectorAll('mark')].map((m) => m.textContent)).toEqual(['login', 'login', 'login']);
    expect(row.querySelectorAll('svg.lucide-file-text, svg.lucide-message-square')).toHaveLength(2);
    expect(row.querySelector('svg.lucide-bot')).toBeTruthy();
  });

  it('jumps to a page and runs commands without asking the server', async () => {
    const input = await open();
    fireEvent.change(input, { target: { value: 'sett' } });
    fireEvent.click(await screen.findByRole('option', { name: /nav.settings/ }));
    expect(nav).toHaveBeenCalledWith('/team/s1/settings');
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true });
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'dark' } });
    fireEvent.click(await screen.findByRole('option', { name: /search.commands.dark/ }));
    expect(theme.setTheme).toHaveBeenCalledWith('dark');
  });

  it('with an empty query offers New issue and the recently viewed issues', async () => {
    rememberIssue('s1', { id: 'i9', identifier: 'ACM-9', title: 'Seen before', status_category: 'started' });
    await open();
    expect(options()).toEqual(['search.commands.newIssue', 'ACM-9Seen before']);
    fireEvent.click(screen.getByText('Seen before'));
    expect(nav).toHaveBeenCalledWith('/team/s1/issues/i9');
    expect(api.get).not.toHaveBeenCalledWith(expect.stringContaining('/search?'));
  });

  it('服务端结果回来前，先在任务目录和项目列表上按编号 / 标题秒出；回来后描述、评论命中接在下面', async () => {
    let answer: (v: unknown) => void = () => {};
    api.get.mockImplementation((url: string) => {
      if (url.endsWith('/search/catalog')) return Promise.resolve({ issues: [
        { id: 'i1', identifier: 'ACM-1', number: 1, title: 'login old', status_category: 'done' },
        { id: 'i2', identifier: 'ACM-2', number: 2, title: 'login new', status_category: 'started' },
        { id: 'i4', identifier: 'ACM-4', number: 4, title: 'unrelated', status_category: 'started' },
      ] });
      if (url.endsWith('/projects')) return Promise.resolve([{ id: 'p1', title: 'Login revamp', icon: '🚀', status: 'planned' }]);
      if (url.includes('/search?')) return new Promise((resolve) => (answer = resolve));
      return Promise.resolve([]);
    });
    const input = await open();
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/team/v1/spaces/s1/projects'));
    fireEvent.change(input, { target: { value: 'login' } });
    await screen.findByRole('option', { name: /ACM-2/ });
    expect(options()).toEqual(['🚀Login revampstatus.planned', 'ACM-2login new', 'ACM-1login old']);
    expect(screen.getAllByRole('option')[0].getAttribute('aria-disabled')).toBeNull();
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/team/v1/spaces/s1/search?q=login'));
    act(() => answer({
      issues: [
        { id: 'i2', identifier: 'ACM-2', title: 'login new', status_category: 'started' },
        { id: 'i1', identifier: 'ACM-1', title: 'login old', status_category: 'done' },
        { id: 'i4', identifier: 'ACM-4', title: 'unrelated', status_category: 'started', matched_comment_snippet: 'see login' },
      ],
      projects: [{ id: 'p1', title: 'Login revamp', icon: '🚀', status: 'planned' }],
    }));
    await screen.findByRole('option', { name: /see login/ });
    expect(options()).toEqual(['🚀Login revampstatus.planned', 'ACM-2login new', 'ACM-1login old', 'ACM-4unrelatedsee login']);
  });

  it('Ctrl/Cmd + 点击或回车把任务开在独立窗口，不在当前页跳转', async () => {
    const openIssueWindow = vi.fn(async () => true);
    Object.assign(window, { electronAPI: { team: { openIssueWindow } } });
    api.get.mockImplementation(async (url: string) => (url.includes('/search?') ? RESULT : []));
    const input = await open();
    fireEvent.change(input, { target: { value: 'login' } });
    fireEvent.click(await screen.findByRole('option', { name: /the login page/ }), { ctrlKey: true });
    expect(openIssueWindow).toHaveBeenCalledWith('s1', 'i2');
    expect(nav).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true });
    const again = await screen.findByRole('combobox');
    fireEvent.change(again, { target: { value: 'login' } });
    await screen.findByRole('option', { name: /the login page/ });
    fireEvent.keyDown(again, { key: 'ArrowDown' });
    fireEvent.keyDown(again, { key: 'Enter', metaKey: true });
    expect(openIssueWindow).toHaveBeenLastCalledWith('s1', 'i2');
    // 项目没有独立窗口：Ctrl+点击照常跳转
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true });
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'login' } });
    fireEvent.click(await screen.findByRole('option', { name: /Login revamp/ }), { ctrlKey: true });
    expect(nav).toHaveBeenCalledWith('/team/s1/projects/p1');
  });

  it('在任务详情里命令面板有「复制任务链接」：复制的是任务提及，粘贴进评论会变成任务卡片', async () => {
    rememberIssue('s1', { id: 'i9', identifier: 'ACM-9', title: 'Seen before', status_category: 'started' });
    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    render(<MemoryRouter initialEntries={['/team/s1/issues/i9']}><TeamSearch spaceId="s1" pages={PAGES} /></MemoryRouter>);
    act(() => {
      fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true });
    });
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'link' } });
    fireEvent.click(await screen.findByRole('option', { name: /search.commands.copyLink/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('[ACM-9](mention://issue/i9)'));
  });
});

function Me() {
  const me = useTeamMe();
  return <span>{me ? `${me.id}/${me.username}` : 'none'}</span>;
}

describe('useTeamMe', () => {
  it('fetches /me once per signed-in account and shares it', async () => {
    api.get.mockResolvedValue({ id: 'u-alice', username: 'alice', display_name: 'Alice' });
    render(<><Me /><Me /></>);
    expect(await screen.findAllByText('u-alice/alice')).toHaveLength(2);
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(api.get).toHaveBeenCalledWith('/team/v1/me');
    cleanup();
    auth.user = { id: 'awb:bob' };
    api.get.mockResolvedValue({ id: 'u-bob', username: 'bob', display_name: 'Bob' });
    render(<Me />);
    expect(await screen.findByText('u-bob/bob')).toBeTruthy();
  });
});

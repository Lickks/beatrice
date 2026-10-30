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
    { id: 'p1', title: 'Login revamp', status: 'planned' },
    { id: 'p2', title: 'Login v0', status: 'cancelled' },
  ],
};
const PAGES = [{ page: 'settings', label: 'settings', icon: Settings }];

beforeEach(() => {
  api.get.mockReset();
  nav.mockReset();
  theme.setTheme.mockReset();
  localStorage.clear();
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
    const row = await screen.findByRole('option', { name: /ACM-2/ });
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
    expect(api.get).not.toHaveBeenCalled();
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

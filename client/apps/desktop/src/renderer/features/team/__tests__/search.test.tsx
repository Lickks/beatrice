// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn() }));
const nav = vi.hoisted(() => vi.fn());
const auth = vi.hoisted(() => ({ user: { id: 'awb:alice' } as { id: string } | null }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
}));
vi.mock('react-router-dom', async (orig) => ({ ...(await orig<typeof import('react-router-dom')>()), useNavigate: () => nav }));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => auth }));

import { flattenResults, TeamSearch } from '../search/TeamSearch';
import { useTeamMe } from '../useTeamMe';

const RESULT = {
  issues: [
    { id: 'i1', identifier: 'ACM-1', title: 'login old', status_category: 'done', status_name: 'Done' },
    { id: 'i2', identifier: 'ACM-2', title: 'login new', status_category: 'started', status_name: 'In progress' },
  ],
  projects: [{ id: 'p1', title: 'Login revamp' }],
  employees: [{ id: 'e1', name: 'LoginBot' }],
  squads: [],
  skills: [],
  comments: [{ id: 'c1', issue_id: 'i2', issue_identifier: 'ACM-2', issue_title: 'login new', snippet: 'the login page' }],
};

beforeEach(() => {
  api.get.mockReset();
  nav.mockReset();
});
afterEach(cleanup);

describe('TeamSearch', () => {
  it('orders groups with closed issues last', () => {
    expect(flattenResults(RESULT).map((i) => `${i.group}:${i.page}`)).toEqual([
      'issues:issues/i2', 'projects:projects/p1', 'employees:employees/e1', 'comments:issues/i2', 'closed:issues/i1',
    ]);
  });

  it('opens with Ctrl+K, moves with arrows and jumps on Enter', async () => {
    api.get.mockResolvedValue(RESULT);
    render(<MemoryRouter><TeamSearch spaceId="s1" /></MemoryRouter>);
    act(() => {
      fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    });
    const input = await screen.findByRole('combobox');
    fireEvent.change(input, { target: { value: 'login' } });
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/team/v1/spaces/s1/search?q=login'));
    await screen.findByText('Login revamp');
    expect(screen.getByText('search.groups.closed')).toBeTruthy();
    expect(screen.getAllByRole('option')[0].getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(nav).toHaveBeenCalledWith('/team/s1/projects/p1');
    await waitFor(() => expect(screen.queryByRole('combobox')).toBeNull());
  });

  it('clicking a comment snippet opens its issue', async () => {
    api.get.mockResolvedValue(RESULT);
    render(<MemoryRouter><TeamSearch spaceId="s1" /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: /search.trigger/ }));
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'page' } });
    fireEvent.click(await screen.findByText('the login page'));
    expect(nav).toHaveBeenCalledWith('/team/s1/issues/i2');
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

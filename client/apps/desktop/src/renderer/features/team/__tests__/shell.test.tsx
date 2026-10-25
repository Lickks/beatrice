// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useParams } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: 'u1' }) }));
vi.mock('@/components/title-bar/MenuButton', () => ({ MenuButton: () => null }));
vi.mock('@/components/title-bar/WindowControls', () => ({ WindowControls: () => null }));
vi.mock('@/components/sidebar/UserInfoSection', () => ({ UserInfoSection: () => <div data-testid="account-bar" /> }));
vi.mock('../issues/catalog', () => ({ IssueCatalogProvider: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('../issues/CreateIssueDialog', () => ({
  CreateIssueDialog: ({ open }: { open: boolean }) => (open ? <div role="dialog" aria-label="create-issue" /> : null),
}));
vi.mock('@/hooks/useTheme', () => ({ useTheme: () => ({ theme: 'system', setTheme: () => {} }) }));
vi.mock('../api', () => ({ teamApi: { get } }));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));

import { ModeSwitcher } from '../ModeSwitcher';
import { loadMode, loadRoute, saveRoute, teamMode } from '../modeStore';
import { spaceColor, UnreadBadge } from '../NavBits';
import { TeamLayout } from '../TeamLayout';
import type { TeamSpacesState } from '../useTeamSpaces';

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function Where() {
  return <div data-testid="where">{useLocation().pathname}</div>;
}

function TeamSwitcher({ state }: { state: TeamSpacesState }) {
  return <ModeSwitcher current={teamMode(useParams().spaceId ?? '')} state={state} />;
}

function respond(routes: Record<string, unknown>) {
  get.mockImplementation(async (path: string) => {
    if (path in routes) {
      const value = routes[path];
      if (value instanceof Error) throw value;
      return value;
    }
    throw new Error(`unexpected ${path}`);
  });
}

function openMenu() {
  const trigger = screen.getByRole('button', { name: 'switcher.label' });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.keyDown(trigger, { key: 'Enter' });
}

const SPACES = [
  { id: 's1', name: 'Chip', slug: 'chip', role: 'owner' as const },
  { id: 's2', name: 'Infra', slug: 'infra', role: 'member' as const },
];

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  Element.prototype.scrollIntoView ??= () => {};
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    onchange: null,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  localStorage.clear();
  get.mockReset();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ModeSwitcher', () => {
  const state = (over: Partial<TeamSpacesState> = {}): TeamSpacesState => ({
    spaces: SPACES,
    unread: { s1: 3 },
    loaded: true,
    refresh: () => {},
    ...over,
  });

  it('lists Solo, my team spaces with pending counts, and create', async () => {
    render(
      <MemoryRouter initialEntries={['/cc-agent']}>
        <ModeSwitcher current="solo" state={state()} />
      </MemoryRouter>,
    );
    expect(loadMode('u1')).toBe('solo');
    openMenu();
    const items = await screen.findAllByRole('menuitem');
    expect(items.map((el) => el.textContent)).toEqual([
      'switcher.solo',
      'CChip3',
      'IInfra',
      'switcher.createSpace',
    ]);
  });

  it('shows only Solo and create when the space list is unavailable', async () => {
    render(
      <MemoryRouter>
        <ModeSwitcher current="solo" state={state({ spaces: [], unread: {}, loaded: false })} />
      </MemoryRouter>,
    );
    openMenu();
    const items = await screen.findAllByRole('menuitem');
    expect(items.map((el) => el.textContent)).toEqual(['switcher.solo', 'switcher.createSpace']);
  });

  it('switching to a space remembers the mode and opens its inbox', async () => {
    render(
      <MemoryRouter initialEntries={['/cc-agent']}>
        <ModeSwitcher current="solo" state={state()} />
        <Where />
      </MemoryRouter>,
    );
    openMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: /Infra/ }));
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/team/s2/inbox'));
    expect(loadMode('u1')).toBe('team:s2');
  });

  it('switching between spaces keeps the page type; a detail page lands on its list', async () => {
    render(
      <MemoryRouter initialEntries={['/team/s1/issues/i9']}>
        <ModeSwitcher current="team:s1" state={state()} />
        <Where />
      </MemoryRouter>,
    );
    openMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: /Infra/ }));
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/team/s2/issues'));
  });

  it('switching back restores where I was in each mode, and falls back when the remembered page is gone', async () => {
    saveRoute('u1', teamMode('s2'), '/team/s2/issues/i7');
    render(
      <MemoryRouter initialEntries={['/cc-agent/sess-1?x=1']}>
        <Routes>
          <Route
            path="/team/:spaceId/*"
            element={<><TeamSwitcher state={state()} /><Where /></>}
          />
          <Route path="*" element={<><ModeSwitcher current="solo" state={state()} /><Where /></>} />
        </Routes>
      </MemoryRouter>,
    );
    const where = () => screen.getByTestId('where').textContent;
    respond({ '/team/v1/issues/i7': { id: 'i7' } });
    openMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: /Infra/ }));
    await waitFor(() => expect(where()).toBe('/team/s2/issues/i7'));

    openMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'switcher.solo' }));
    await waitFor(() => expect(where()).toBe('/cc-agent/sess-1'));

    respond({ '/team/v1/issues/i7': new Error('404') });
    openMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: /Infra/ }));
    await waitFor(() => expect(where()).toBe('/team/s2/inbox'));
  });

  it('shows the attention dot only for pending items in other spaces', () => {
    const { container, rerender } = render(
      <MemoryRouter>
        <ModeSwitcher current="team:s1" state={state()} />
      </MemoryRouter>,
    );
    const trigger = () => container.querySelector('button[aria-label="switcher.label"]')!;
    const dots = () => trigger().querySelectorAll('span[title]').length;
    expect(dots()).toBe(0);
    rerender(
      <MemoryRouter>
        <ModeSwitcher current="team:s1" state={state({ unread: { s1: 3, s2: 1 } })} />
      </MemoryRouter>,
    );
    expect(dots()).toBe(1);
    expect(trigger().querySelector('span[title]')?.getAttribute('title')).toBe('switcher.pendingElsewhere');
  });
});

describe('UnreadBadge / spaceColor', () => {
  it('hides zero, caps at 99+, and inverts on the selected row', () => {
    const { container, rerender } = render(<UnreadBadge count={0} />);
    expect(container.textContent).toBe('');
    rerender(<UnreadBadge count={120} />);
    expect(container.textContent).toBe('99+');
    expect(container.firstElementChild?.className).toContain('accent-cta-bg-pure');
    rerender(<UnreadBadge count={3} inverted />);
    expect(container.firstElementChild?.className).toContain('bg-[var(--sidebar-item-active-foreground)]');
  });

  it('gives different space ids stable, distinct colors', () => {
    expect(spaceColor('s1')).toBe(spaceColor('s1'));
    expect(new Set(['s1', 's2', 's3', 's4'].map(spaceColor)).size).toBeGreaterThan(1);
  });
});

describe('TeamLayout', () => {
  function renderAt(path: string) {
    return render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/team/:spaceId" element={<TeamLayout />}>
            <Route path="*" element={<Where />} />
          </Route>
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>,
    );
  }

  it('renders the Multica-style navigation for the current space', async () => {
    respond({
      '/team/v1/spaces': SPACES,
      '/team/v1/inbox/unread-summary': { s1: 2 },
      '/team/v1/spaces/s1/pins': [{ id: 'p1', item_type: 'issue', item_id: 'i9', title: 'Tape-out' }],
    });
    renderAt('/team/s1/issues');
    const nav = screen.getByRole('complementary', { name: 'nav.ariaLabel' });
    await screen.findByText('Tape-out');
    const links = Array.from(nav.querySelectorAll('a')).map((a) => [a.textContent, a.getAttribute('href')]);
    expect(links).toEqual([
      ['nav.inbox2', '/team/s1/inbox'],
      ['nav.myIssues', '/team/s1/my-issues'],
      ['nav.chat', '/team/s1/chat'],
      ['Tape-out', '/team/s1/issues/i9'],
      ['nav.issues', '/team/s1/issues'],
      ['nav.projects', '/team/s1/projects'],
      ['nav.autopilots', '/team/s1/autopilots'],
      ['nav.employees', '/team/s1/employees'],
      ['nav.squads', '/team/s1/squads'],
      ['nav.skills', '/team/s1/skills'],
      ['nav.usage', '/team/s1/usage'],
      ['nav.settings', '/team/s1/settings'],
    ]);
    for (const label of ['nav.groups.pinned', 'nav.groups.work', 'nav.groups.aiTeam']) {
      expect(screen.getByText(label)).toBeTruthy();
    }
    expect(nav.querySelector('a[aria-current="page"]')?.getAttribute('href')).toBe('/team/s1/issues');
    expect(loadMode('u1')).toBe('team:s1');
  });

  it('collapses with Ctrl+B, opens new issue with C, and folds groups', async () => {
    respond({ '/team/v1/spaces': SPACES, '/team/v1/inbox/unread-summary': {}, '/team/v1/spaces/s1/pins': [] });
    renderAt('/team/s1/issues');
    const nav = () => screen.queryByRole('complementary', { name: 'nav.ariaLabel' });
    expect(nav()).toBeTruthy();
    expect(nav()!.contains(screen.getByTestId('account-bar'))).toBe(false);

    fireEvent.keyDown(window, { key: 'b', code: 'KeyB', ctrlKey: true });
    expect(nav()).toBeNull();
    expect(screen.getByRole('button', { name: 'contentHeader.toggleSidebar' }).getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: 'contentHeader.toggleSidebar' }));
    expect(nav()).toBeTruthy();

    fireEvent.keyDown(window, { key: 'c' });
    expect(await screen.findByRole('dialog', { name: 'create-issue' })).toBeTruthy();

    const work = screen.getByRole('button', { name: 'nav.groups.work' });
    expect(work.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(work);
    expect(work.getAttribute('aria-expanded')).toBe('false');
    // 当前「任务」页在收起的「工作」里：标题带点；「AI 团队」收起时没有
    expect(work.querySelectorAll('span[aria-hidden]').length).toBe(1);
    const aiTeam = screen.getByRole('button', { name: 'nav.groups.aiTeam' });
    fireEvent.click(aiTeam);
    expect(aiTeam.querySelectorAll('span[aria-hidden]').length).toBe(0);
  });

  it('remembers the page per space so `/` returns to it', async () => {
    respond({ '/team/v1/spaces': SPACES, '/team/v1/inbox/unread-summary': {}, '/team/v1/spaces/s1/pins': [] });
    renderAt('/team/s1/projects?tab=x');
    await act(async () => {});
    expect(loadRoute('u1', teamMode('s1'))).toBe('/team/s1/projects?tab=x');
  });

  it('hides pins on failure and falls back to Solo when I am no longer in the space', async () => {
    respond({
      '/team/v1/spaces': [SPACES[1]],
      '/team/v1/inbox/unread-summary': new Error('down'),
      '/team/v1/spaces/s1/pins': new Error('down'),
    });
    renderAt('/team/s1/inbox');
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/cc-agent'));
  });

  it('stays put when the space list cannot be fetched', async () => {
    respond({});
    renderAt('/team/s1/inbox');
    await act(async () => {});
    expect(screen.getByTestId('where').textContent).toBe('/team/s1/inbox');
    expect(screen.queryByText('nav.groups.pinned')).toBeNull();
  });
});

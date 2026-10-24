// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: 'u1' }) }));
vi.mock('@/components/title-bar/MenuButton', () => ({ MenuButton: () => null }));
vi.mock('@/components/title-bar/WindowControls', () => ({ WindowControls: () => null }));
vi.mock('@/hooks/useTheme', () => ({ useTheme: () => ({ theme: 'system', setTheme: () => {} }) }));
vi.mock('../api', () => ({ teamApi: { get } }));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));

import { ModeSwitcher } from '../ModeSwitcher';
import { loadMode } from '../modeStore';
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
    expect(screen.getByTestId('where').textContent).toBe('/team/s2/inbox');
    expect(loadMode('u1')).toBe('team:s2');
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

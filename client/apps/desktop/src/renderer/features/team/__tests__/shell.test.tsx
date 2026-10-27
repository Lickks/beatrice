// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useParams } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { get, put, sortable, auth } = vi.hoisted(() => ({
  get: vi.fn(),
  put: vi.fn(async () => []),
  /** 侧栏置顶区的 SortableList：拖拽在 jsdom 里模拟不了，记下 onReorder 直接调（真组件另有 SortableList.test） */
  sortable: { onReorder: null as null | ((ids: string[]) => void) },
  auth: { dataOwnerId: 'u1', user: null as { name: string; avatar: string | null } | null },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => auth }));
vi.mock('@/components/title-bar/MenuButton', () => ({ MenuButton: () => null }));
vi.mock('@/components/title-bar/WindowControls', () => ({ WindowControls: () => null }));
vi.mock('@/components/sidebar/UserInfoSection', () => ({ UserInfoSection: () => <div data-testid="account-bar" /> }));
vi.mock('../issues/catalog', () => ({ IssueCatalogProvider: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('../issues/CreateIssueDialog', () => ({
  CreateIssueDialog: ({ open }: { open: boolean }) => (open ? <div role="dialog" aria-label="create-issue" /> : null),
}));
vi.mock('@/hooks/useTheme', () => ({ useTheme: () => ({ theme: 'system', setTheme: () => {} }) }));
vi.mock('../api', () => ({ teamApi: { get, put } }));
vi.mock('@/components/sidebar/SortableList', () => ({
  SortableList: <T,>({ items, getId, renderItem, onReorder }: {
    items: T[]; getId: (t: T) => string; renderItem: (t: T, i: number) => React.ReactNode; onReorder: (ids: string[]) => void;
  }) => {
    sortable.onReorder = onReorder;
    return <div>{items.map((it, i) => <div key={getId(it)}>{renderItem(it, i)}</div>)}</div>;
  },
}));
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
  auth.user = null;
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

  it('Solo is labelled with its own name, not the signed-in user; the current space has only a check, its unread lives on the inbox row', async () => {
    auth.user = { name: 'marcus', avatar: null };
    const { container } = render(
      <MemoryRouter>
        <ModeSwitcher current="team:s1" state={state({ unread: { s1: 3, s2: 2 } })} />
      </MemoryRouter>,
    );
    openMenu();
    const items = await screen.findAllByRole('menuitem');
    expect(items.map((el) => el.textContent)).toEqual(['Mswitcher.solo', 'CChip', 'IInfra2', 'switcher.createSpace']);
    expect(items[1].querySelector('svg')).not.toBeNull();
    cleanup();
    render(
      <MemoryRouter>
        <ModeSwitcher current="solo" state={state()} />
      </MemoryRouter>,
    );
    expect(container.ownerDocument.querySelector('button[aria-label="switcher.label"]')!.textContent).toBe('Mswitcher.solo3');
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

  it('the button counts unread in other spaces (9+), with a tooltip line per space', async () => {
    const { container, rerender } = render(
      <MemoryRouter>
        <ModeSwitcher current="team:s1" state={state()} />
      </MemoryRouter>,
    );
    const trigger = () => container.querySelector('button[aria-label="switcher.label"]')!;
    expect(trigger().textContent).toBe('CChip');
    rerender(
      <MemoryRouter>
        <ModeSwitcher current="solo" state={state({ unread: { s1: 3, s2: 8 } })} />
      </MemoryRouter>,
    );
    expect(trigger().textContent).toBe('switcher.solo9+');
    fireEvent.focus(trigger());
    expect((await screen.findByRole('tooltip')).textContent).toBe('switcher.unreadInSpace\nswitcher.unreadInSpace');
  });

  it('a space with unread opens its inbox instead of the remembered page', async () => {
    saveRoute('u1', teamMode('s1'), '/team/s1/projects');
    saveRoute('u1', teamMode('s2'), '/team/s2/projects');
    render(
      <MemoryRouter initialEntries={['/cc-agent']}>
        <ModeSwitcher current="solo" state={state()} />
        <Where />
      </MemoryRouter>,
    );
    openMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: /Chip/ }));
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/team/s1/inbox'));
    openMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: /Infra/ }));
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/team/s2/projects'));
  });

  it('compact shows only the avatar and puts the name in the tooltip', async () => {
    const { container } = render(
      <MemoryRouter>
        <ModeSwitcher compact current="team:s2" state={state()} />
      </MemoryRouter>,
    );
    const trigger = container.querySelector('button[aria-label="switcher.label"]')!;
    expect(trigger.textContent).toBe('I3');
    fireEvent.focus(trigger);
    expect((await screen.findByRole('tooltip')).textContent).toBe('Infra\nswitcher.unreadInSpace');
  });
});

describe('UnreadBadge / spaceColor', () => {
  it('hides zero, caps at 99+, and inverts on the selected row', () => {
    const { container, rerender } = render(<UnreadBadge count={0} />);
    expect(container.textContent).toBe('');
    rerender(<UnreadBadge count={120} />);
    expect(container.textContent).toBe('99+');
    rerender(<UnreadBadge count={12} max={9} />);
    expect(container.textContent).toBe('9+');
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
      ['nav.goals', '/team/s1/goals'],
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

  it('reorders pins by dragging: shows the new order at once and saves positions 1..n (Multica useReorderPins)', async () => {
    respond({
      '/team/v1/spaces': SPACES,
      '/team/v1/inbox/unread-summary': {},
      '/team/v1/spaces/s1/pins': [
        { id: 'p1', item_type: 'issue', item_id: 'i9', title: 'Tape-out' },
        { id: 'p2', item_type: 'project', item_id: 'pj', title: 'Wafer' },
      ],
    });
    renderAt('/team/s1/issues');
    await screen.findByText('Wafer');
    const pinned = () => Array.from(document.querySelectorAll('a')).map((a) => a.textContent).filter((t) => t === 'Tape-out' || t === 'Wafer');
    expect(pinned()).toEqual(['Tape-out', 'Wafer']);
    // 置顶行是链接：不走浏览器自带的链接拖拽
    expect(screen.getByText('Wafer').closest('a')?.getAttribute('draggable')).toBe('false');
    act(() => sortable.onReorder!(['p2', 'p1']));
    expect(pinned()).toEqual(['Wafer', 'Tape-out']);
    expect(put).toHaveBeenCalledWith('/team/v1/spaces/s1/pins/reorder', { items: [{ id: 'p2', position: 1 }, { id: 'p1', position: 2 }] });
  });

  it('mirrors the unread total of all spaces onto the taskbar badge, only once it is fetched', async () => {
    const setTeamUnread = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('electronAPI', { notificationSetTeamUnread: setTeamUnread });
    respond({ '/team/v1/spaces': SPACES, '/team/v1/inbox/unread-summary': { s1: 2, s2: 5 }, '/team/v1/spaces/s1/pins': [] });
    renderAt('/team/s1/issues');
    await waitFor(() => expect(setTeamUnread).toHaveBeenCalledWith(7));
    expect(setTeamUnread).not.toHaveBeenCalledWith(0); // 挂载时的空初值不清角标
  });

  it('collapses with Ctrl+B, opens new issue with C, and folds groups', async () => {
    respond({ '/team/v1/spaces': SPACES, '/team/v1/inbox/unread-summary': {}, '/team/v1/spaces/s1/pins': [] });
    renderAt('/team/s1/issues');
    const nav = () => screen.queryByRole('complementary', { name: 'nav.ariaLabel' });
    expect(nav()).toBeTruthy();
    expect(nav()!.contains(screen.getByTestId('account-bar'))).toBe(false);

    expect(screen.getAllByRole('button', { name: 'switcher.label' })).toHaveLength(1);
    fireEvent.keyDown(window, { key: 'b', code: 'KeyB', ctrlKey: true });
    expect(nav()).toBeNull();
    // 收起后顶栏留一个只有头像的切换器（侧栏里那个 aria-hidden 了），页面标题行多让出它的宽度
    const compact = screen.getByRole('button', { name: 'switcher.label' });
    await waitFor(() => expect(compact.textContent).toBe('C'));
    expect(document.querySelector('main')!.style.getPropertyValue('--team-chrome-inset')).toBe('100px');
    expect(screen.getByRole('button', { name: 'contentHeader.toggleSidebar' }).getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: 'contentHeader.toggleSidebar' }));
    expect(nav()).toBeTruthy();

    fireEvent.keyDown(window, { key: 'c', code: 'KeyC' });
    expect(await screen.findByRole('dialog', { name: 'create-issue' })).toBeTruthy();

    const work = screen.getByRole('button', { name: 'nav.groups.work' });
    expect(work.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(work);
    expect(work.getAttribute('aria-expanded')).toBe('false');
    // 当前「任务」页在收起的「工作」里：标题换成选中样式并写出「任务」；「AI 团队」收起时没有
    expect(work.className).toContain('bg-sidebar-item-active');
    expect(work.textContent).toBe('nav.groups.worknav.issues');
    const aiTeam = screen.getByRole('button', { name: 'nav.groups.aiTeam' });
    fireEvent.click(aiTeam);
    expect(aiTeam.className).not.toContain('bg-sidebar-item-active');
    expect(aiTeam.textContent).toBe('nav.groups.aiTeam');
  });

  it('caps the navigation at 240px in a narrow window without touching the saved width', async () => {
    respond({ '/team/v1/spaces': SPACES, '/team/v1/inbox/unread-summary': {}, '/team/v1/spaces/s1/pins': [] });
    localStorage.setItem('sidebar-width', '351');
    const wide = window.matchMedia;
    window.matchMedia = ((query: string) => ({ ...wide(query), matches: query === '(max-width: 1099px)' })) as typeof window.matchMedia;
    try {
      const { container } = renderAt('/team/s1/inbox');
      await act(async () => {});
      expect((container.querySelector('aside') as HTMLElement).style.width).toBe('240px');
      expect(localStorage.getItem('sidebar-width')).toBe('351');
    } finally {
      window.matchMedia = wide;
    }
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

  it('opens the first-run guide instead when no space is left and I never went through it', async () => {
    respond({
      '/team/v1/spaces': [],
      '/team/v1/inbox/unread-summary': {},
      '/team/v1/spaces/s1/pins': [],
      '/team/v1/me': { id: 'u1', username: 'u1', display_name: 'u1', onboarded_at: null },
    });
    renderAt('/team/s1/inbox');
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/team-onboarding'));
  });

  it('stays put when the space list cannot be fetched', async () => {
    respond({});
    renderAt('/team/s1/inbox');
    await act(async () => {});
    expect(screen.getByTestId('where').textContent).toBe('/team/s1/inbox');
    expect(screen.queryByText('nav.groups.pinned')).toBeNull();
  });
});

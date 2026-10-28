// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn() }));
const me = vi.hoisted(() => ({ current: { id: 'u1', username: 'alice', display_name: 'alice', profile_description: '', onboarded_at: null as string | null } }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}(${Object.values(o).join('|')})` : k),
    i18n: { language: 'zh-CN' },
  }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: 'u1', user: { id: 'awb:u1' } }) }));
vi.mock('@/components/title-bar/WindowControls', () => ({ WindowControls: () => null }));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));
vi.mock('../useTeamMe', () => ({
  useTeamMe: () => me.current,
  loadTeamMe: async () => me.current,
  saveTeamMe: (patch: object) => api.patch('/team/v1/me', patch),
  completeOnboarding: () => api.post('/team/v1/me/onboarding/complete', {}),
}));
vi.mock('../pages/CreateSpaceDialog', () => ({
  CreateSpaceDialog: ({ open, onCreated }: { open: boolean; onCreated: (s: { id: string }, tpl: boolean) => void }) =>
    open ? (
      <div role="dialog">
        <button type="button" onClick={() => onCreated({ id: 's9' }, false)}>make space</button>
        <button type="button" onClick={() => onCreated({ id: 's9' }, true)}>make from template</button>
      </div>
    ) : null,
}));

vi.mock('../issues/catalog', () => ({ IssueCatalogProvider: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('../issues/IssuesView', () => ({ IssuesView: () => <div data-testid="issues-view" /> }));
vi.mock('../issues/createdToast', () => ({ useIssueCreatedToast: () => () => {} }));
vi.mock('../issues/CreateIssueDialog', () => ({
  CreateIssueDialog: ({ open, defaults, onCreated }: { open: boolean; defaults?: object; onCreated: (i: { id: string }) => void }) =>
    open ? (
      <div role="dialog" data-defaults={JSON.stringify(defaults)}>
        <button type="button" onClick={() => onCreated({ id: 'i1' })}>create issue</button>
      </div>
    ) : null,
}));

import { loadMode } from '../modeStore';
import { ModeSwitcher } from '../ModeSwitcher';
import { IssuesPage } from '../pages/IssuesPage';
import { needsOnboarding, OnboardingStrip } from '../onboarding/OnboardingStrip';
import { aboutYouText, TeamOnboarding } from '../onboarding/TeamOnboarding';

function Where() {
  const loc = useLocation();
  return <div data-testid="where">{loc.pathname + loc.search}</div>;
}

function renderFlow() {
  return render(
    <MemoryRouter initialEntries={['/team-onboarding']}>
      <Routes>
        <Route path="/team-onboarding" element={<TeamOnboarding />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );
}

const where = () => screen.getByTestId('where').textContent;

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.post.mockResolvedValue({});
  api.patch.mockResolvedValue({});
  me.current = { ...me.current, profile_description: '', onboarded_at: null };
});
afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('needsOnboarding', () => {
  it('only for someone who never finished the guide and has no team space', () => {
    expect(needsOnboarding({ onboarded_at: null }, 0)).toBe(true);
    expect(needsOnboarding({ onboarded_at: '2026-10-27T00:00:00Z' }, 0)).toBe(false);
    expect(needsOnboarding({ onboarded_at: null }, 1)).toBe(false);
    expect(needsOnboarding(null, 0)).toBe(false);
  });
});

describe('aboutYouText', () => {
  const t = (k: string, o?: Record<string, unknown>) => (o ? `${k}(${Object.values(o).join('|')})` : k);
  it('writes the answered halves only', () => {
    expect(aboutYouText(t, 'engineer', [])).toBe('onboarding.profileRole(onboarding.role.engineer)');
    expect(aboutYouText(t, null, ['ship_code', 'evaluate'])).toBe(
      'onboarding.profileUseCases(onboarding.useCase.ship_codeonboarding.listSeparatoronboarding.useCase.evaluate)',
    );
    expect(aboutYouText(t, null, [])).toBe('');
  });
});

describe('TeamOnboarding', () => {
  it('welcome → about you (saved into the profile) → space → first employee page', async () => {
    renderFlow();
    fireEvent.click(screen.getByRole('button', { name: 'onboarding.welcome.start' }));
    expect(screen.getByRole('button', { name: 'onboarding.continue' })).toHaveProperty('disabled', true);
    fireEvent.click(screen.getByRole('button', { name: 'onboarding.role.engineer' }));
    fireEvent.click(screen.getByRole('button', { name: 'onboarding.useCase.ship_code' }));
    fireEvent.click(screen.getByRole('button', { name: 'onboarding.continue' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalled());
    expect(api.patch).toHaveBeenCalledWith('/team/v1/me', {
      profile_description: 'onboarding.profileBoth(onboarding.role.engineer|onboarding.useCase.ship_code)',
    });
    // 建空间的窗口直接弹出来
    fireEvent.click(await screen.findByRole('button', { name: 'make space' }));
    await waitFor(() => expect(where()).toBe('/team/s9/employees?new&onboarding'));
    expect(loadMode('u1')).toBe('team:s9');
    expect(api.post).not.toHaveBeenCalled(); // 还没走完
  });

  it('does not overwrite an «about you» the user already wrote', async () => {
    me.current = { ...me.current, profile_description: 'Ops lead' };
    renderFlow();
    fireEvent.click(screen.getByRole('button', { name: 'onboarding.welcome.start' }));
    fireEvent.click(screen.getByRole('button', { name: 'onboarding.role.ops' }));
    fireEvent.click(screen.getByRole('button', { name: 'onboarding.continue' }));
    await screen.findByRole('button', { name: 'make space' });
    expect(api.patch).not.toHaveBeenCalled();
  });

  it('skipping on the welcome page records the guide as done and goes back to Solo', async () => {
    renderFlow();
    fireEvent.click(screen.getByRole('button', { name: 'onboarding.welcome.skip' }));
    await waitFor(() => expect(where()).toBe('/cc-agent'));
    expect(api.post).toHaveBeenCalledWith('/team/v1/me/onboarding/complete', {});
  });

  it('a space made from a template ends the guide and opens the template install', async () => {
    renderFlow();
    fireEvent.click(screen.getByRole('button', { name: 'onboarding.welcome.start' }));
    fireEvent.click(screen.getByRole('button', { name: 'onboarding.skipStep' }));
    fireEvent.click(await screen.findByRole('button', { name: 'make from template' }));
    await waitFor(() => expect(where()).toBe('/team/s9/settings?tab=templates&install=pick'));
    expect(api.post).toHaveBeenCalledWith('/team/v1/me/onboarding/complete', {});
  });
});

describe('OnboardingStrip', () => {
  it('shows the step and skipping finishes the guide', async () => {
    const onSkip = vi.fn();
    render(<OnboardingStrip step="issue" onSkip={onSkip} />);
    expect(screen.getByRole('status').textContent).toContain('onboarding.progress(4|4|onboarding.steps.issue)');
    fireEvent.click(screen.getByRole('button', { name: 'onboarding.skipGuide' }));
    await waitFor(() => expect(onSkip).toHaveBeenCalled());
    expect(api.post).toHaveBeenCalledWith('/team/v1/me/onboarding/complete', {});
  });
});

describe('entry points', () => {
  const state = (n: number) => ({
    spaces: Array.from({ length: n }, (_, i) => ({ id: `s${i}`, name: `S${i}`, icon: null })),
    unread: {}, loaded: true, refresh: () => {},
  }) as never;
  const openCreate = async () => {
    const trigger = screen.getByRole('button', { name: 'switcher.label' });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
    if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'switcher.createSpace' }));
  };
  const renderSwitcher = (n: number) =>
    render(
      <MemoryRouter initialEntries={['/cc-agent']}>
        <ModeSwitcher current="solo" state={state(n)} />
        <Where />
      </MemoryRouter>,
    );

  it('「新建团队空间」 opens the guide the first time someone without a space enters Team', async () => {
    renderSwitcher(0);
    await openCreate();
    await waitFor(() => expect(where()).toBe('/team-onboarding'));
  });

  it('otherwise it opens the create-space dialog as before', async () => {
    me.current = { ...me.current, onboarded_at: '2026-10-27T00:00:00Z' };
    renderSwitcher(0);
    await openCreate();
    expect(await screen.findByRole('button', { name: 'make space' })).toBeTruthy();
    expect(where()).toBe('/cc-agent');
  });

  it('the last step opens «new issue» assigned to the new employee; creating it ends the guide and opens the issue', async () => {
    render(
      <MemoryRouter initialEntries={['/team/s9/issues?onboarding&assignee=e1']}>
        <Routes>
          <Route path="/team/:spaceId/issues" element={<IssuesPage />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(document.querySelector('[data-onboarding-strip="issue"]')).toBeTruthy();
    expect(JSON.parse(screen.getByRole('dialog').getAttribute('data-defaults')!)).toEqual({ assignee_type: 'employee', assignee_id: 'e1' });
    fireEvent.click(screen.getByRole('button', { name: 'create issue' }));
    await waitFor(() => expect(where()).toBe('/team/s9/issues/i1'));
    expect(api.post).toHaveBeenCalledWith('/team/v1/me/onboarding/complete', {});
  });
});

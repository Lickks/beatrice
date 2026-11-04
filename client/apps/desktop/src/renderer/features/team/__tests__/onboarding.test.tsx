// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn() }));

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
  completeOnboarding: () => api.post('/team/v1/me/onboarding/complete', {}),
}));
// 引擎 / 模型 / 思考强度的控件另有单测；这里点一下就当选好了 Codex 的某个模型（Amadeus 和模板员工共用这一组）
vi.mock('../employees/EmployeeForm', () => ({
  EngineModelFields: ({ disabled, onChange }: { disabled?: boolean; onChange: (p: object) => void }) => (
    <button type="button" disabled={disabled} onClick={() => onChange({ engine: 'codex', model: 'm-codex', effort: 'high' })}>
      pick runtime
    </button>
  ),
}));

import { TeamApiError } from '../api';
import { loadMode } from '../modeStore';
import { ModeSwitcher } from '../ModeSwitcher';
import { needsOnboarding } from '../onboarding/onboardingCommon';
import { TeamOnboarding } from '../onboarding/TeamOnboarding';
import { teamQueryClient } from '../query/client';
import { spaceListOptions } from '../query/queries';

const SPACE = { id: 's9', name: 'Acme', slug: 'acme', role: 'owner' };
const TEMPLATE = { id: 't1', name: 'Starter kit', summary: { employees: 1 } };

function Where() {
  const loc = useLocation();
  return <div data-testid="where">{loc.pathname + loc.search}</div>;
}

function renderFlow(back?: string) {
  return render(
    <MemoryRouter initialEntries={[{ pathname: '/team-onboarding', state: back ? { back } : null }]}>
      <Routes>
        <Route path="/team-onboarding" element={<TeamOnboarding />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );
}

const where = () => screen.getByTestId('where').textContent;
const fillName = () => fireEvent.change(screen.getByLabelText('create.name'), { target: { value: 'Acme' } });
const createButton = () => screen.getByRole('button', { name: 'onboarding.create' });
const create = () => fireEvent.click(createButton());
const employeesSection = () => within(screen.getByRole('region', { name: 'onboarding.employees' }));
const pickRuntime = () => fireEvent.click(employeesSection().getByRole('button', { name: 'pick runtime' }));
const pickTemplate = async () => fireEvent.click(await screen.findByRole('radio', { name: 'Starter kit' }));
const RUNTIME = { engine: 'codex', model: 'm-codex', effort: 'high' };
const BEA = (sid: string) => `/team/v1/spaces/${sid}/employees/beatrice`;

/** 建空间成功；`install` 决定装模板的结果 */
function serve(install: () => Promise<unknown> = async () => ({ created: [] })) {
  api.get.mockImplementation(async (path: string) => (path === '/team/v1/templates' ? [TEMPLATE] : []));
  api.post.mockImplementation(async (path: string) => {
    if (path === '/team/v1/spaces') return SPACE;
    if (path === '/team/v1/templates/t1/install') return install();
    if (path.endsWith('/employees/beatrice')) return { id: 'b1' };
    return {};
  });
}

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  teamQueryClient.clear();
  for (const fn of Object.values(api)) fn.mockReset();
  serve();
});
afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('needsOnboarding', () => {
  it('only for someone who never entered Team and has no team space', () => {
    expect(needsOnboarding({ onboarded_at: null }, 0)).toBe(true);
    expect(needsOnboarding({ onboarded_at: '2026-10-27T00:00:00Z' }, 0)).toBe(false);
    expect(needsOnboarding({ onboarded_at: null }, 1)).toBe(false);
    expect(needsOnboarding(null, 0)).toBe(false);
  });
});

describe('TeamOnboarding', () => {
  it('one page: blank space + Amadeus with the chosen engine, model and effort → Amadeus chat', async () => {
    renderFlow();
    fillName();
    // Amadeus 默认开着，模型没选好前不能创建
    expect(screen.getByRole('switch', { name: 'onboarding.amadeus.enable' }).getAttribute('aria-checked')).toBe('true');
    expect(createButton()).toHaveProperty('disabled', true);
    pickRuntime();
    create();
    await waitFor(() => expect(where()).toBe('/team/s9/chat?employee=b1'));
    expect(api.post).toHaveBeenCalledWith('/team/v1/spaces', { name: 'Acme', slug: 'acme', issue_prefix: 'ACME' });
    expect(api.post).toHaveBeenCalledWith(BEA('s9'), { engine: 'codex', model: 'm-codex', effort: 'high', language: 'zh' });
    expect(loadMode('u1')).toBe('team:s9');
    expect(teamQueryClient.getQueryData(spaceListOptions().queryKey)).toEqual([SPACE]);
    expect(api.post).toHaveBeenCalledWith('/team/v1/me/onboarding/complete', {});
  });

  it('with Amadeus turned off: creates only the space and opens the issues page', async () => {
    renderFlow();
    fillName();
    fireEvent.click(screen.getByRole('switch', { name: 'onboarding.amadeus.enable' }));
    expect(employeesSection().queryByRole('button', { name: 'pick runtime' })).toBeNull();
    create();
    await waitFor(() => expect(where()).toBe('/team/s9/issues'));
    expect(api.post).not.toHaveBeenCalledWith(BEA('s9'), expect.anything());
    expect(api.post).toHaveBeenCalledWith('/team/v1/me/onboarding/complete', {});
  });

  it('cancel goes back to where the user came from without creating anything', async () => {
    renderFlow('/team/s1/projects?tab=x');
    fillName();
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));
    await waitFor(() => expect(where()).toBe('/team/s1/projects?tab=x'));
    expect(api.post).toHaveBeenCalledWith('/team/v1/me/onboarding/complete', {});
    expect(api.post).not.toHaveBeenCalledWith('/team/v1/spaces', expect.anything());
  });

  it('the back button also returns to where the user came from', async () => {
    renderFlow('/team/s1/issues');
    fireEvent.click(screen.getByRole('button', { name: 'onboarding.back' }));
    await waitFor(() => expect(where()).toBe('/team/s1/issues'));
  });

  it('cancel without a known origin goes to Solo', async () => {
    renderFlow();
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));
    await waitFor(() => expect(where()).toBe('/cc-agent'));
  });

  it('from a template: one engine and model for the template employees and Amadeus', async () => {
    renderFlow();
    fillName();
    expect(screen.getByRole('radio', { name: 'onboarding.blank' }).getAttribute('aria-checked')).toBe('true');
    await pickTemplate();
    expect(screen.getByRole('radio', { name: 'Starter kit' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('radio', { name: 'onboarding.blank' }).getAttribute('aria-checked')).toBe('false');
    expect(screen.getByText('onboarding.templateRuntimeHint')).toBeTruthy();
    expect(createButton()).toHaveProperty('disabled', true);
    expect(employeesSection().getAllByRole('button', { name: 'pick runtime' })).toHaveLength(1);
    pickRuntime();
    create();
    await waitFor(() => expect(where()).toBe('/team/s9/chat?employee=b1'));
    expect(api.post).toHaveBeenCalledWith('/team/v1/templates/t1/install', { space_id: 's9', ...RUNTIME, renames: {} });
    expect(api.post).toHaveBeenCalledWith(BEA('s9'), { ...RUNTIME, language: 'zh' });
  });

  it('from a template with Amadeus off: still asks for the engine and model, installs, then opens issues', async () => {
    renderFlow();
    fillName();
    await pickTemplate();
    fireEvent.click(screen.getByRole('switch', { name: 'onboarding.amadeus.enable' }));
    expect(createButton()).toHaveProperty('disabled', true);
    pickRuntime();
    create();
    await waitFor(() => expect(where()).toBe('/team/s9/issues'));
    expect(api.post).toHaveBeenCalledWith('/team/v1/templates/t1/install', { space_id: 's9', ...RUNTIME, renames: {} });
    expect(api.post).not.toHaveBeenCalledWith(BEA('s9'), expect.anything());
  });

  it('shows Amadeus with its default avatar (Kurisu in the lab coat)', () => {
    renderFlow();
    const face = screen.getByRole('region', { name: 'onboarding.employees' }).querySelector('[data-avatar-preset]');
    expect(face?.getAttribute('data-avatar-preset')).toBe('steins-gate/kurisu');
  });

  it('with many templates shows three, folds the rest, and keeps the picked one visible after folding', async () => {
    const many = Array.from({ length: 5 }, (_, i) => ({ id: `t${i + 1}`, name: `Kit ${i + 1}`, summary: { employees: 1 } }));
    api.get.mockImplementation(async (path: string) => (path === '/team/v1/templates' ? many : []));
    renderFlow();
    const group = within(screen.getByRole('radiogroup', { name: 'onboarding.startTitle' }));
    await group.findByRole('radio', { name: 'Kit 1' });
    expect(group.getAllByRole('radio').map((r) => r.getAttribute('aria-label'))).toEqual(['onboarding.blank', 'Kit 1', 'Kit 2', 'Kit 3']);
    fireEvent.click(screen.getByRole('button', { name: 'onboarding.allTemplates(5)' }));
    fireEvent.click(group.getByRole('radio', { name: 'Kit 5' }));
    fireEvent.click(screen.getByRole('button', { name: 'onboarding.fewerTemplates' }));
    expect(group.getAllByRole('radio').map((r) => r.getAttribute('aria-label'))).toEqual(['onboarding.blank', 'Kit 1', 'Kit 2', 'Kit 5']);
    expect(group.getByRole('radio', { name: 'Kit 5' }).getAttribute('aria-checked')).toBe('true');
  });

  it('a failed template install keeps the created space, says so, and retry only does what is left', async () => {
    let fail = true;
    serve(async () => {
      if (fail) throw new TeamApiError('boom', 'template_not_found', 404);
      return { created: [] };
    });
    renderFlow();
    fillName();
    await pickTemplate();
    pickRuntime();
    create();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('onboarding.installFailed(Acme|errors.template_not_found(errors.generic))');
    // 空间已建好：字段锁住、不能再取消，按钮变成重试；Amadeus 还没启用
    expect(screen.getByLabelText('create.name')).toHaveProperty('disabled', true);
    expect(screen.getByRole('radio', { name: 'onboarding.blank' })).toHaveProperty('disabled', true);
    expect(screen.queryByRole('button', { name: 'common.cancel' })).toBeNull();
    expect(api.post).not.toHaveBeenCalledWith(BEA('s9'), expect.anything());
    expect(loadMode('u1')).toBe('team:s9');

    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'onboarding.retry' }));
    await waitFor(() => expect(where()).toBe('/team/s9/chat?employee=b1'));
    expect(api.post.mock.calls.filter(([p]) => p === '/team/v1/spaces')).toHaveLength(1);
  });

  it('a failed Amadeus enable keeps the space; the user can retry it or open the space', async () => {
    let fail = true;
    api.post.mockImplementation(async (path: string) => {
      if (path === '/team/v1/spaces') return SPACE;
      if (path === BEA('s9')) {
        if (fail) throw new TeamApiError('no model', 'team_employee_no_model', 400);
        return { id: 'b1' };
      }
      return {};
    });
    renderFlow();
    fillName();
    pickRuntime();
    create();
    expect((await screen.findByRole('alert')).textContent).toContain('onboarding.amadeusFailed(Acme|');
    expect(screen.getByRole('button', { name: 'onboarding.enterSpace' })).toBeTruthy();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'onboarding.retry' }));
    await waitFor(() => expect(where()).toBe('/team/s9/chat?employee=b1'));
    expect(api.post.mock.calls.filter(([p]) => p === '/team/v1/spaces')).toHaveLength(1);
  });

  it('after a failure the user can open the space instead', async () => {
    serve(async () => {
      throw new TeamApiError('boom', 'template_not_found', 404);
    });
    renderFlow();
    fillName();
    await pickTemplate();
    pickRuntime();
    create();
    fireEvent.click(await screen.findByRole('button', { name: 'onboarding.enterSpace' }));
    await waitFor(() => expect(where()).toBe('/team/s9/issues'));
    expect(api.post).toHaveBeenCalledWith('/team/v1/me/onboarding/complete', {});
  });
});

describe('entry point', () => {
  const state = (n: number) => ({
    spaces: Array.from({ length: n }, (_, i) => ({ id: `s${i}`, name: `S${i}`, icon: null })),
    unread: {}, loaded: true, refresh: () => {},
  }) as never;

  it.each([0, 2])('「新建团队空间」 opens the full-page flow and cancel returns to the page it came from (%i spaces)', async (n) => {
    render(
      <MemoryRouter initialEntries={['/cc-agent?x=1']}>
        <ModeSwitcher current="solo" state={state(n)} />
        <Routes>
          <Route path="/team-onboarding" element={<TeamOnboarding />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>,
    );
    const trigger = screen.getByRole('button', { name: 'switcher.label' });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
    if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'switcher.createSpace' }));
    fireEvent.click(await screen.findByRole('button', { name: 'common.cancel' }));
    await waitFor(() => expect(where()).toBe('/cc-agent?x=1'));
  });
});

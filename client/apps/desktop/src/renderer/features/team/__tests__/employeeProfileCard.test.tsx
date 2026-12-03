// @vitest-environment jsdom
/** 数字员工头像：点了进员工页（在按钮里让给按钮）、悬停 0.5 秒弹资料卡（引擎 · 模型、负载、Skills、所有者）。 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  patch: vi.fn(),
  del: vi.fn(),
}));
const nav = vi.hoisted(() => vi.fn());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o && 'n' in o ? `${k}(${String(o.n)})` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('react-router-dom', async (orig) => ({
  ...(await orig<typeof import('react-router-dom')>()),
  useNavigate: () => nav,
}));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'awb:alice' } }) }));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));

import { IssueCatalogProvider } from '../issues/catalog';
import { TeamApiError } from '../api';
import { ActorAvatar, EmployeeProfileFace } from '../avatar/ActorAvatar';
import { ActivityRow } from '../components/ActivityRow';
import { ProjectDistribution } from '../projects/ProjectProgress';
import { employeeKeys } from '../query/pageQueries';
import { workspaceKeys } from '../query/queries';
import { createRealtimeSync } from '../query/realtime';
import { teamQueryClient } from '../query/client';

const EMP = {
  id: 'e1',
  space_id: 's1',
  name: 'Zed',
  avatar: '',
  description: 'reviews PRs',
  owner_id: 'u1',
  owner_name: 'Alice',
  engine: 'codex',
  model: 'gpt-6-sol',
  skills: [
    { id: 'k1', name: 'review', description: '', enabled: true },
    { id: 'k2', name: 'off-skill', description: '', enabled: false },
  ],
  archived_at: null as string | null,
};
let employee = EMP;

beforeEach(() => {
  nav.mockReset();
  api.get.mockReset();
  teamQueryClient.clear();
  employee = EMP;
  api.get.mockImplementation(async (path: string) => {
    if (path === '/team/v1/employees/e1') return employee;
    if (path.includes('/runs?status=active')) {
      return [
        { id: 'r1', employee_id: 'e1', status: 'running' },
        { id: 'r2', employee_id: 'e1', status: 'queued' },
        { id: 'r3', employee_id: 'other', status: 'running' },
      ];
    }
    if (path.endsWith('/members'))
      return [{ user_id: 'u1', role: 'owner', username: 'alice', display_name: 'Alice' }];
    if (path === '/team/v1/spaces/s1/employees?include_archived=true'
      || path === '/team/v1/spaces/s1/employees?include_archived=true&include_deleted=true')
      return [{ id: 'e1', name: 'Zed', avatar: '', owner_id: 'u1', archived_at: null }];
    return [];
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const inSpace = (ui: React.ReactNode) =>
  render(
    <MemoryRouter initialEntries={['/team/s1/issues']}>
      <Routes>
        <Route
          path="/team/:spaceId/*"
          element={<IssueCatalogProvider spaceId="s1">{ui}</IssueCatalogProvider>}
        />
      </Routes>
    </MemoryRouter>,
  );

async function hover() {
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  vi.useFakeTimers();
  fireEvent.mouseEnter(document.querySelector('[data-employee-link="e1"]')!.parentElement!);
  expect(document.querySelector('[data-hover-card="employee"]')).toBeNull();
  act(() => vi.advanceTimersByTime(500));
  vi.useRealTimers();
}

describe('数字员工头像', () => {
  it('点头像进员工页；在按钮里时让给按钮', () => {
    const onRow = vi.fn();
    inSpace(
      <>
        <ActorAvatar name="Zed" type="employee" id="e1" />
        <button type="button" onClick={onRow}>
          <ActorAvatar name="Zed" type="employee" id="e1" />
        </button>
      </>,
    );
    const [link, inner] = Array.from(document.querySelectorAll('[data-employee-link="e1"]'));
    fireEvent.click(link);
    expect(nav).toHaveBeenCalledWith('/team/s1/employees/e1');
    nav.mockReset();
    fireEvent.click(inner);
    expect(nav).not.toHaveBeenCalled();
    expect(onRow).toHaveBeenCalled();
  });

  it('悬停 0.5 秒弹资料卡：引擎 · 模型、负载、启用的 Skills、所有者，「详情 →」进员工页', async () => {
    inSpace(<ActorAvatar name="Zed" type="employee" id="e1" hoverCard />);
    await hover();
    const card = await waitFor(() => {
      const el = document.querySelector('[data-hover-card="employee"]') as HTMLElement;
      expect(el.textContent).toContain('workload.working(1)');
      return el;
    });
    expect(card.textContent).toContain('Zed');
    expect(card.textContent).toContain('Codex · gpt-6-sol');
    expect(card.textContent).toContain('review');
    expect(card.textContent).not.toContain('off-skill');
    expect(card.textContent).toContain('Alice');
    expect(card.textContent).not.toContain('Claude');
    fireEvent.click(screen.getByRole('button', { name: 'profileCard.detailLink' }));
    expect(nav).toHaveBeenCalledWith('/team/s1/employees/e1');
  });

  it('任务分布悬停员工名字显示资料，点员工行仍按负责人筛选', async () => {
    const onFilter = vi.fn();
    inSpace(<ProjectDistribution onFilter={onFilter} data={{
      scope: 3, completed: 1, started: 0, cancelled: 0, history: [], completion_date: null,
      assignees: [
        { key: 'employee:e1', count: 2, completed: 1 },
        { key: 'employee:unknown', count: 1, completed: 0 },
      ],
      labels: [],
    }} />);
    const row = await screen.findByRole('button', { name: 'Zed 1/2' });
    fireEvent.mouseEnter(screen.getByText('Zed'));
    const card = await screen.findByRole('dialog', { name: 'profileCard.label' });
    await waitFor(() => expect(card.textContent).toContain('Codex · gpt-6-sol'));
    fireEvent.click(screen.getByRole('button', { name: 'profileCard.detailLink' }));
    expect(nav).toHaveBeenCalledWith('/team/s1/employees/e1');
    expect(onFilter).not.toHaveBeenCalled();

    fireEvent.click(row);
    expect(onFilter).toHaveBeenCalledWith({ field: 'assignee', value: 'employee:e1' });
    expect(screen.getByRole('button', { name: 'insights.unknownAssignee 0/1' }).getAttribute('title')).toBe('insights.unknownAssignee');
  });

  it('能管的人看资料卡也没有「设置」按钮，只留「详情 →」', async () => {
    employee = { ...EMP, can_manage: true } as typeof EMP;
    inSpace(<ActorAvatar name="Zed" type="employee" id="e1" hoverCard />);
    await hover();
    await waitFor(() => {
      const el = document.querySelector('[data-hover-card="employee"]') as HTMLElement;
      expect(el.textContent).toContain('Zed');
    });
    expect(screen.queryByRole('button', { name: 'profileCard.settings' })).toBeNull();
    expect(screen.getByRole('button', { name: 'profileCard.detailLink' })).toBeTruthy();
  });

  it('已归档的写已归档、没有「详情 →」', async () => {
    employee = { ...EMP, engine: 'claude', model: 'm1', archived_at: '2026-01-01' };
    inSpace(<ActorAvatar name="Zed" type="employee" id="e1" hoverCard />);
    await hover();
    const card = await waitFor(() => {
      const el = document.querySelector('[data-hover-card="employee"]') as HTMLElement;
      expect(el.textContent).toContain('Claude Code');
      return el;
    });
    expect(card.textContent).toContain('Claude Code · m1');
    expect(card.textContent).toContain('profileCard.archived');
    expect(screen.queryByRole('button', { name: 'profileCard.detailLink' })).toBeNull();
  });

  it('详情后台重取返回 403 时，不展示仍存着的旧资料', async () => {
    const key = employeeKeys.detail('s1', 'e1');
    teamQueryClient.setQueryData(key, EMP);
    inSpace(<ActorAvatar name="Zed" type="employee" id="e1" hoverCard />);
    await hover();
    await screen.findByText('Codex · gpt-6-sol');
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/employees/e1') throw new TeamApiError('forbidden', 'team_employee_access_forbidden', 403);
      return [];
    });
    await act(async () => {
      await teamQueryClient.invalidateQueries({ queryKey: key });
    });
    await screen.findByText('profileCard.unavailable');
    expect(screen.queryByText('Codex · gpt-6-sol')).toBeNull();
  });

  it('取不到员工时写不可用', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/employees/e1') throw new TeamApiError('gone', 'not_found', 404);
      return [];
    });
    inSpace(<ActorAvatar name="Zed" type="employee" id="e1" hoverCard />);
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    vi.useFakeTimers();
    fireEvent.mouseEnter(document.querySelector('[data-employee-link="e1"]')!.parentElement!);
    act(() => vi.advanceTimersByTime(500));
    vi.useRealTimers();
    await screen.findByText('profileCard.unavailable');
  });
});

describe('资料卡接入动态行', () => {
  it('资料卡的点击和激活键不触发外层行，原头像点击仍触发行', async () => {
    const onRowClick = vi.fn();
    const onRowKey = vi.fn();
    inSpace(<button type="button" onClick={onRowClick} onKeyDown={onRowKey}>
      <EmployeeProfileFace id="e1" name="Zed" />
    </button>);
    await waitFor(() => expect(teamQueryClient.getQueryData(workspaceKeys.employees('s1'))).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'e1' })])));
    const face = document.querySelector('[data-avatar="employee"]')!;
    fireEvent.click(face);
    expect(onRowClick).toHaveBeenCalledTimes(1);
    fireEvent.mouseEnter(face);
    const detail = await screen.findByRole('button', { name: 'profileCard.detailLink' });
    expect(fireEvent.keyDown(detail, { key: 'Enter' })).toBe(true);
    fireEvent.click(detail);
    expect(onRowKey).not.toHaveBeenCalled();
    expect(onRowClick).toHaveBeenCalledTimes(1);
    expect(nav).toHaveBeenCalledWith('/team/s1/employees/e1');
  });

  it('目标切换取消旧头像的计时与已打开的卡片', async () => {
    const next = { ...EMP, id: 'e2', name: 'Next', model: 'other-model' };
    teamQueryClient.setQueryData(workspaceKeys.employees('s1'), [EMP, next]);
    teamQueryClient.setQueryData(employeeKeys.detail('s1', 'e1'), EMP);
    teamQueryClient.setQueryData(employeeKeys.detail('s1', 'e2'), next);
    const row = (id: string) => <ActivityRow actor={{ type: 'employee', id }}
      systemLabel="System" action="edited" timestamp="2026-11-25T00:00:00Z" />;
    const app = (id: string) => (
      <MemoryRouter initialEntries={['/team/s1/issues']}>
        <IssueCatalogProvider spaceId="s1">{row(id)}</IssueCatalogProvider>
      </MemoryRouter>
    );
    const { rerender, container } = render(app('e1'));
    const face = () => container.querySelector('[data-avatar="employee"]')!;
    vi.useFakeTimers();
    fireEvent.mouseEnter(face());
    act(() => vi.advanceTimersByTime(400));
    rerender(app('e2'));
    act(() => vi.advanceTimersByTime(600));
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.mouseEnter(face());
    act(() => vi.advanceTimersByTime(500));
    expect(screen.getByRole('dialog').textContent).toContain('other-model');
    rerender(app('e1'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('只给当前可查看的员工头像弹卡，撤权后即使详情仍在缓存也关卡', async () => {
    inSpace(<ActivityRow actor={{ type: 'employee', id: 'e1', name: 'Zed' }}
      systemLabel="System" action="edited" timestamp="2026-11-25T00:00:00Z" />);
    await waitFor(() => expect(teamQueryClient.getQueryData(workspaceKeys.employees('s1'))).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'e1' })])));
    const face = document.querySelector('[data-avatar="employee"]')!;
    fireEvent.mouseEnter(face);
    expect(document.querySelector('[data-hover-card="employee"]')).toBeNull();
    await screen.findByText('Codex · gpt-6-sol');
    expect(teamQueryClient.getQueryData(employeeKeys.detail('s1', 'e1'))).toEqual(EMP);
    const currentGet = api.get.getMockImplementation()!;
    api.get.mockImplementation((path: string) => path === '/team/v1/spaces/s1/employees?include_archived=true'
      || path === '/team/v1/employees/e1'
      ? new Promise(() => {})
      : currentGet(path));
    const sync = createRealtimeSync(teamQueryClient);
    try {
      act(() => sync.handle({ type: 'employee:access_changed', space_id: 's1', user_id: 'u1' }));
      expect(teamQueryClient.getQueryData(workspaceKeys.employees('s1'))).toBeUndefined();
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    } finally {
      sync.dispose();
    }
    expect(teamQueryClient.getQueryData(employeeKeys.detail('s1', 'e1'))).toBeUndefined();
    const detailCalls = () => api.get.mock.calls.filter(([path]) => path === '/team/v1/employees/e1').length;
    const requestsAtRevoke = detailCalls();
    vi.useFakeTimers();
    fireEvent.mouseEnter(document.querySelector('[data-avatar="employee"]')!);
    act(() => vi.advanceTimersByTime(600));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(detailCalls()).toBe(requestsAtRevoke);
  });
});

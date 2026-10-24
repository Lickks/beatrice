// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
}));
vi.mock('../../api', async (orig) => ({ ...(await orig<typeof import('../../api')>()), teamApi: api }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('@/components/settings/AwbRemoteHostsSection', () => ({ AwbRemoteHostsSection: () => <div>ssh-hosts</div> }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { EmployeeDetailPage } from '../../pages/EmployeeDetailPage';
import { EmployeesPage } from '../../pages/EmployeesPage';
import { employeeSshCall, workloadOf, type TeamEmployee } from '../types';

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function emp(over: Partial<TeamEmployee>): TeamEmployee {
  return {
    id: 'e1', space_id: 's1', username: 'emp-a', owner_id: 'u1', owner_name: 'Alice', name: 'Reviewer',
    avatar: '', description: '', instructions: '', starters: [], engine: 'claude', model: '', effort: '',
    access: 'private', access_members: [], memory_enabled: true, max_concurrent: 6, custom_args: [],
    custom_env_count: 0, mcp_config: {}, mcp_config_redacted: false, skills: [], archived_at: null,
    archived_by: null, created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z',
    can_manage: true, can_invoke: true, is_owner: true, ...over,
  };
}

const MEMBERS = [
  { user_id: 'u1', role: 'owner', username: 'alice', display_name: 'Alice', kind: 'human' },
  { user_id: 'u2', role: 'member', username: 'bob', display_name: 'Bob', kind: 'human' },
];

function routes(table: Record<string, unknown>) {
  api.get.mockImplementation(async (path: string) => {
    const key = Object.keys(table).find((k) => path.startsWith(k));
    if (key === undefined) throw new Error(`unexpected GET ${path}`);
    return table[key];
  });
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  Element.prototype.scrollIntoView ??= () => {};
  for (const fn of Object.values(api)) fn.mockReset();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function at(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/team/:spaceId/employees" element={<EmployeesPage />} />
        <Route path="/team/:spaceId/employees/:employeeId" element={<EmployeeDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('workloadOf', () => {
  it('counts running before queued', () => {
    const runs = [
      { id: 'r1', employee_id: 'e1', issue_id: null, kind: 'issue', status: 'queued', created_at: '' },
      { id: 'r2', employee_id: 'e1', issue_id: null, kind: 'issue', status: 'running', created_at: '' },
      { id: 'r3', employee_id: 'e2', issue_id: null, kind: 'issue', status: 'queued', created_at: '' },
    ];
    expect(workloadOf(runs, 'e1')).toEqual({ state: 'working', running: 1, queued: 1 });
    expect(workloadOf(runs, 'e2').state).toBe('queued');
    expect(workloadOf(runs, 'e3').state).toBe('idle');
  });
});

describe('employeeSshCall', () => {
  it('maps the SSH host component calls onto the employee endpoints', async () => {
    api.get.mockResolvedValue({ hosts: [] });
    const call = employeeSshCall('e1');
    await call('ssh_host_list');
    await call('ssh_host_add', { id: 'web', host: 'h' });
    await call('ssh_host_update', { id: 'web', new_id: 'web2' });
    await call('ssh_host_test', { id: 'web' });
    await call('ssh_host_remove', { id: 'web' });
    expect(await call('ssh_host_secret', { id: 'web' })).toEqual({});
    expect(api.get).toHaveBeenCalledWith('/team/v1/employees/e1/ssh-hosts');
    expect(api.post).toHaveBeenCalledWith('/team/v1/employees/e1/ssh-hosts', { id: 'web', host: 'h' });
    expect(api.put).toHaveBeenCalledWith('/team/v1/employees/e1/ssh-hosts/web', { id: 'web', new_id: 'web2' });
    expect(api.post).toHaveBeenCalledWith('/team/v1/employees/e1/ssh-hosts/test', { id: 'web' });
    expect(api.del).toHaveBeenCalledWith('/team/v1/employees/e1/ssh-hosts/web');
  });
});

describe('EmployeesPage', () => {
  it('scopes to mine by default, shows workload, and lists others under all', async () => {
    routes({
      '/team/v1/spaces/s1/employees': [
        emp({ id: 'e1', name: 'Mine' }),
        emp({ id: 'e2', name: 'Theirs', is_owner: false, owner_name: 'Bob' }),
        emp({ id: 'e3', name: 'Old', archived_at: '2026-10-02T00:00:00Z' }),
      ],
      '/team/v1/spaces/s1/runs': [{ id: 'r', employee_id: 'e1', issue_id: null, kind: 'issue', status: 'running', created_at: '' }],
      '/team/v1/spaces/s1/members': MEMBERS,
    });
    at('/team/s1/employees');
    expect(await screen.findByText('Mine')).toBeTruthy();
    expect(screen.queryByText('Theirs')).toBeNull();
    expect(screen.queryByText('Old')).toBeNull();
    expect(screen.getByText('workload.working')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /scope.all/ }));
    expect(screen.getByText('Theirs')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /scope.archived/ }));
    expect(screen.getByText('Old')).toBeTruthy();
    expect(screen.queryByText('Mine')).toBeNull();
  });

  it('drafts with AI, lets the user edit, then creates with the edited values', async () => {
    routes({
      '/team/v1/spaces/s1/employees': [],
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/spaces/s1/models': { engine: 'codex', models: [{ id: 'gpt-x', display_name: 'GPT X', efforts: ['low'], default_effort: 'low' }], default_model: 'gpt-x' },
      '/team/v1/employees/new': emp({ id: 'new' }),
    });
    api.post.mockImplementation(async (path: string, body: Record<string, unknown>) => {
      if (path.endsWith('/employees/draft')) {
        return { name: 'PR 审查', description: '审 PR', instructions: '只审不改', starters: [{ label: '审查', prompt: '审一下' }] };
      }
      if (path.endsWith('/employees')) return emp({ id: 'new', ...(body as Partial<TeamEmployee>) });
      throw new Error(path);
    });
    at('/team/s1/employees');
    fireEvent.click(await screen.findByRole('button', { name: /new/ }));
    fireEvent.click(await screen.findByText('create.ai'));
    fireEvent.change(screen.getByLabelText('create.aiDescribe'), { target: { value: '帮我审 PR' } });
    fireEvent.click(screen.getByRole('radio', { name: 'Codex' }));
    fireEvent.click(screen.getByRole('button', { name: 'create.generate' }));
    const name = (await screen.findByLabelText('form.name')) as HTMLInputElement;
    expect(name.value).toBe('PR 审查');
    expect((screen.getByLabelText('form.instructions') as HTMLTextAreaElement).value).toBe('只审不改');
    expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/employees/draft', { description: '帮我审 PR', engine: 'codex' });
    fireEvent.change(name, { target: { value: 'PR 审查员' } });
    fireEvent.click(screen.getByRole('radio', { name: 'access.space' }));
    fireEvent.click(screen.getByRole('button', { name: 'create.submit' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/employees', expect.anything()));
    const body = api.post.mock.calls.find(([p]) => p === '/team/v1/spaces/s1/employees')![1];
    expect(body).toMatchObject({
      name: 'PR 审查员', engine: 'codex', access: 'space', access_members: [], instructions: '只审不改',
      starters: [{ label: '审查', prompt: '审一下' }],
    });
  });

  it('manual create needs a name and an engine', async () => {
    routes({
      '/team/v1/spaces/s1/employees': [],
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/spaces/s1/models': { engine: 'claude', models: [], default_model: '' },
    });
    at('/team/s1/employees');
    fireEvent.click(await screen.findByRole('button', { name: /new/ }));
    fireEvent.click(await screen.findByText('create.blank'));
    const submit = screen.getByRole('button', { name: 'create.submit' }) as HTMLButtonElement;
    fireEvent.change(screen.getByLabelText('form.name'), { target: { value: 'Bot' } });
    expect(submit.disabled).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: 'Claude Code' }));
    expect(submit.disabled).toBe(false);
  });
});

describe('EmployeeDetailPage', () => {
  it('hides environment and SSH from people who cannot manage it', async () => {
    routes({
      '/team/v1/employees/e1': emp({ can_manage: false, is_owner: false, mcp_config: null, mcp_config_redacted: true }),
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
    });
    at('/team/s1/employees/e1');
    await screen.findByRole('tab', { name: 'tabs.overview' });
    expect(screen.queryByRole('tab', { name: 'tabs.env' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'tabs.ssh' })).toBeNull();
    expect(screen.queryByRole('button', { name: /actions.transfer/ })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'tabs.settings' }));
    expect(screen.getByText('settings.mcpRedacted')).toBeTruthy();
  });

  it('env values are masked and saved as a map', async () => {
    routes({
      '/team/v1/employees/e1/env': { env: { GITLAB_TOKEN: 'glpat-secret' } },
      '/team/v1/employees/e1': emp({}),
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
    });
    api.put.mockResolvedValue({ env: { GITLAB_TOKEN: 'glpat-new' } });
    at('/team/s1/employees/e1');
    fireEvent.click(await screen.findByRole('tab', { name: 'tabs.env' }));
    const value = (await screen.findByDisplayValue('glpat-secret')) as HTMLInputElement;
    expect(value.type).toBe('password');
    fireEvent.change(value, { target: { value: 'glpat-new' } });
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith('/team/v1/employees/e1/env', { env: { GITLAB_TOKEN: 'glpat-new' } }),
    );
  });

  it('transfers ownership to another human member after confirming', async () => {
    routes({
      '/team/v1/employees/e1': emp({}),
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': [...MEMBERS, { user_id: 'ai1', role: 'member', username: 'emp-x', display_name: 'X', kind: 'ai' }],
    });
    api.post.mockResolvedValue(emp({ owner_id: 'u2', owner_name: 'Bob', is_owner: false }));
    at('/team/s1/employees/e1');
    fireEvent.click(await screen.findByRole('button', { name: /actions.transfer/ }));
    const dialog = await screen.findByRole('dialog');
    const select = within(dialog).getByLabelText('transfer.to') as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.value)).toEqual(['', 'u2']);
    fireEvent.change(select, { target: { value: 'u2' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'transfer.confirm' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/employees/e1/transfer', { owner_id: 'u2' }));
  });
});

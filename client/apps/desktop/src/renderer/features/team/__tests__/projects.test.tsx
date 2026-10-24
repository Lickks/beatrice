// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
}));
vi.mock('../api', () => ({
  teamApi: api,
  qs: (p: Record<string, string>) => {
    const parts = Object.entries(p).filter(([, v]) => v);
    return parts.length ? `?${parts.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}` : '';
  },
}));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));

import { ProjectDetailPage } from '../pages/ProjectDetailPage';
import { ProjectsPage } from '../pages/ProjectsPage';
import { ResourceDialog } from '../projects/ResourceDialog';

const PROJECT = {
  id: 'p1', space_id: 's1', title: 'Tapeout', description: 'goal', icon: '🚀', status: 'in_progress', priority: 'high',
  lead_type: 'employee', lead_id: 'e1', start_date: null, due_date: null, created_at: '2026-10-01T00:00:00Z',
  issue_count: 3, done_count: 1, resource_count: 2,
};
const RESOURCES = [
  { id: 'r1', project_id: 'p1', kind: 'awb', ref: { source: 'git', git_url: 'https://gitlab.x/chip.git', ref: 'main' }, label: '', position: 0 },
  { id: 'r2', project_id: 'p1', kind: 'ssh', ref: { host_id: 'eda1', dir: '/data/chip' }, label: '', position: 1 },
];

function Where() {
  return <div data-testid="where">{useLocation().pathname}</div>;
}

function respond(role = 'owner', extra: Record<string, unknown> = {}) {
  const routes: Record<string, unknown> = {
    '/team/v1/spaces/s1': { id: 's1', role },
    '/team/v1/spaces/s1/members': [{ user_id: 'u1', display_name: 'Alice', kind: 'human' }],
    '/team/v1/spaces/s1/employees': [{ id: 'e1', name: 'Eve' }],
    '/team/v1/spaces/s1/pins': [],
    '/team/v1/spaces/s1/projects': [PROJECT],
    '/team/v1/projects/p1': PROJECT,
    '/team/v1/projects/p1/resources': RESOURCES,
    '/team/v1/spaces/s1/issues?project=p1': {
      issues: [
        { id: 'i1', identifier: 'S-1', title: 'RTL', status: 'todo', status_name: 'Todo', priority: 'none', assignee_type: 'employee', assignee_id: 'e1' },
        { id: 'i2', identifier: 'S-2', title: 'DRC', status: 'done', status_name: 'Done', priority: 'none', assignee_type: null, assignee_id: null },
      ],
      total: 2,
    },
    '/team/v1/employees/e1/ssh-hosts': [{ id: 'eda1', host: '10.0.0.5', user: 'eve' }],
    ...extra,
  };
  api.get.mockImplementation(async (path: string) => {
    if (path in routes) return routes[path];
    throw new Error(`unexpected ${path}`);
  });
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/team/:spaceId/projects" element={<ProjectsPage />} />
        <Route path="/team/:spaceId/projects/:projectId" element={<ProjectDetailPage />} />
        <Route path="*" element={null} />
      </Routes>
      <Where />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    platform: 'linux',
    showOpenDirectoryDialog: vi.fn(async () => ({ canceled: false, path: 'C:\\work\\chip-proj' })),
    team: { uploadFolder: vi.fn(async () => ({ id: 'tblob_9', filename: 'chip-proj.zip' })) },
  };
});

afterEach(cleanup);

describe('ProjectsPage', () => {
  it('lists projects with progress, lead and issue count; search queries the server', async () => {
    respond();
    renderAt('/team/s1/projects');
    expect(await screen.findByText('Tapeout')).toBeTruthy();
    expect(screen.getByText('1/3')).toBeTruthy();
    expect(await screen.findByText('Eve')).toBeTruthy();
    expect(screen.getByText('status.in_progress')).toBeTruthy();

    api.get.mockImplementation(async (path: string) => (path.includes('?q=chip') ? [] : []));
    fireEvent.change(screen.getByLabelText('page.search'), { target: { value: 'chip' } });
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/team/v1/spaces/s1/projects?q=chip'));
    expect(await screen.findByText('page.noMatch')).toBeTruthy();
  });

  it('opens the project when a row is clicked', async () => {
    respond();
    renderAt('/team/s1/projects');
    fireEvent.click(await screen.findByText('Tapeout'));
    expect(screen.getByTestId('where').textContent).toBe('/team/s1/projects/p1');
  });
});

describe('ProjectDetailPage', () => {
  it('shows grouped issues, resources with mode badges, and creates an issue in the project', async () => {
    respond('member');
    renderAt('/team/s1/projects/p1');
    expect(await screen.findByText('RTL')).toBeTruthy();
    expect(screen.getByText('Todo · 1')).toBeTruthy();
    expect(screen.getByText('Done · 1')).toBeTruthy();
    await waitFor(() => expect(screen.getAllByTestId('project-resource')).toHaveLength(2));
    expect(screen.getAllByTestId('resource-mode').map((n) => n.textContent)).toEqual(['mode.worktree', 'mode.in_place']);
    expect(screen.getByText('https://gitlab.x/chip.git @ main')).toBeTruthy();
    expect(screen.getByText('eda1:/data/chip')).toBeTruthy();
    expect(screen.getByText('detail.descriptionHint')).toBeTruthy();
    // 普通成员看不到删除
    expect(screen.queryByLabelText('action.delete')).toBeNull();

    api.post.mockResolvedValue({ id: 'i3' });
    fireEvent.change(screen.getByLabelText('detail.newIssue'), { target: { value: 'LVS' } });
    fireEvent.submit(screen.getByLabelText('detail.newIssue').closest('form')!);
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/issues', { title: 'LVS', project_id: 'p1' }),
    );

    fireEvent.click(screen.getByText('RTL'));
    expect(screen.getByTestId('where').textContent).toBe('/team/s1/issues/i1');
  });

  it('groups issues by the project workflow columns, shows the workflow and squad assignees', async () => {
    const st = (key: string, name: string, category: string) => ({ id: key, key, name, category, is_system: false, position: 0, archived_at: null });
    const step = (status_key: string) => ({ status_key, handler: { type: 'none' }, instructions: '' });
    respond('member', {
      '/team/v1/projects/p1': { ...PROJECT, workflow_id: 'wf1' },
      '/team/v1/spaces/s1/projects': [{ ...PROJECT, workflow_id: 'wf1' }],
      '/team/v1/spaces/s1/statuses': [st('todo', 'Todo', 'unstarted'), st('review', 'Review', 'started'), st('done', 'Done', 'done')],
      '/team/v1/spaces/s1/workflows': {
        workflows: [{ id: 'wf1', name: 'Flow', is_default: false, steps: [step('todo'), step('review'), step('done')], project_ids: ['p1'] }],
      },
      '/team/v1/spaces/s1/squads': [{ id: 'sq1', name: 'Core' }],
      '/team/v1/spaces/s1/issues?project=p1': {
        issues: [
          { id: 'i2', identifier: 'S-2', title: 'DRC', status: 'done', status_name: 'Done', priority: 'none', assignee_type: null, assignee_id: null },
          { id: 'i3', identifier: 'S-3', title: 'LEC', status: 'review', status_name: 'Review', priority: 'none', assignee_type: 'squad', assignee_id: 'sq1' },
          { id: 'i1', identifier: 'S-1', title: 'RTL', status: 'todo', status_name: 'Todo', priority: 'none', assignee_type: 'employee', assignee_id: 'e1' },
        ],
        total: 3,
      },
    });
    renderAt('/team/s1/projects/p1');
    expect(await screen.findByText('Flow')).toBeTruthy();
    await waitFor(() => expect(screen.getAllByText(/ · 1$/).map((n) => n.textContent)).toEqual(['Todo · 1', 'Review · 1', 'Done · 1']));
    expect(await screen.findByText('Core')).toBeTruthy();
  });

  it('lets owners delete and edits properties through PATCH', async () => {
    respond('owner');
    api.patch.mockResolvedValue({ ...PROJECT, status: 'paused' });
    api.del.mockResolvedValue({ deleted: true });
    renderAt('/team/s1/projects/p1');
    fireEvent.change(await screen.findByLabelText('field.status'), { target: { value: 'paused' } });
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/projects/p1', { status: 'paused' }));
    fireEvent.click(await screen.findByLabelText('action.delete'));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/projects/p1'));
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/team/s1/projects'));
  });
});

describe('ResourceDialog', () => {
  function open(onSubmit = vi.fn(async () => {})) {
    respond();
    render(<ResourceDialog open onOpenChange={() => {}} spaceId="s1" onSubmit={onSubmit} />);
    return onSubmit;
  }

  it('builds a git resource', async () => {
    const onSubmit = open();
    fireEvent.change(screen.getByLabelText('resource.gitUrl'), { target: { value: ' https://gitlab.x/a.git ' } });
    fireEvent.change(screen.getByLabelText('resource.gitRef'), { target: { value: 'dev' } });
    expect(screen.getByTestId('resource-mode').textContent).toBe('mode.worktree');
    fireEvent.click(screen.getByText('action.save'));
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({ kind: 'awb', ref: { source: 'git', git_url: 'https://gitlab.x/a.git', ref: 'dev' } }),
    );
  });

  it('uploads a local folder through main and uses the blob', async () => {
    const onSubmit = open();
    fireEvent.click(screen.getByRole('radio', { name: 'resource.choice.upload' }));
    fireEvent.click(screen.getByText('resource.pickFolder'));
    expect(await screen.findByText('chip-proj')).toBeTruthy();
    const electron = (window as unknown as { electronAPI: { team: { uploadFolder: ReturnType<typeof vi.fn> } } }).electronAPI;
    expect(electron.team.uploadFolder).toHaveBeenCalledWith('s1', 'C:\\work\\chip-proj');
    expect(screen.getByTestId('resource-mode').textContent).toBe('mode.in_place');
    fireEvent.click(screen.getByText('action.save'));
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({ kind: 'awb', label: 'chip-proj', ref: { source: 'upload', blob_id: 'tblob_9' } }),
    );
  });

  it('builds an SSH resource with host candidates from digital employees', async () => {
    const onSubmit = open();
    fireEvent.click(screen.getByRole('radio', { name: 'resource.choice.ssh' }));
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/team/v1/employees/e1/ssh-hosts'));
    expect(await screen.findByText('Eve · eve@10.0.0.5')).toBeTruthy();
    expect(screen.getByText('resource.hostHint')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('resource.host'), { target: { value: 'eda1' } });
    fireEvent.change(screen.getByLabelText('resource.dir'), { target: { value: '/data/chip' } });
    fireEvent.click(screen.getByText('action.save'));
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({
        kind: 'ssh',
        ref: { host_id: 'eda1', dir: '/data/chip', host_label: 'Eve · eve@10.0.0.5' },
      }),
    );
  });
});

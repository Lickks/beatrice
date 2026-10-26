// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() }));
const space = vi.hoisted(() => ({ role: 'owner', myId: 'u-alice' }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o && 'name' in o ? `${k}:${String(o.name)}` : k),
    i18n: { language: 'zh-CN' },
  }),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: async () => true }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));
vi.mock('../nav', async (orig) => ({ ...(await orig<typeof import('../nav')>()), useTeamSpaceId: () => 's1' }));
vi.mock('../spaces/useSpace', () => ({
  useSpace: () => ({
    space: { id: 's1', role: space.role },
    members: [{ user_id: 'u-alice', username: 'alice' }, { user_id: 'u-bob', username: 'bob' }],
    myId: space.myId,
    refresh: () => {},
  }),
}));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));

import { TeamApiError } from '../api';
import { IssueCatalogProvider } from '../issues/catalog';
import { StatusPicker } from '../issues/pickers';
import { WorkflowsSettings } from '../pages/settings/WorkflowsSettings';
import { nextStatus, type TeamStatus, type Workflow } from '../workflows/model';
import { ProjectWorkflowRow } from '../workflows/ProjectWorkflowRow';
import { WorkflowHandoffConfirm } from '../workflows/WorkflowHandoffConfirm';
import { draftFrom, stepsBody } from '../workflows/WorkflowEditor';

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const status = (key: string, category: TeamStatus['category'], is_system = true): TeamStatus => ({
  id: `st-${key}`, key, name: key.toUpperCase(), description: '', category, color: '#6b7280', icon: '', is_system,
  position: 0, archived_at: null,
});
const STATUSES = [
  status('backlog', 'unstarted'), status('todo', 'unstarted'), status('in_progress', 'started'),
  status('in_review', 'started'), status('blocked', 'started'), status('qa', 'started', false), status('done', 'done'),
  status('cancelled', 'closed'),
];
const step = (status_key: string, extra: Partial<Workflow['steps'][number]> = {}) => ({
  status_key, handler: { type: 'none' as const }, instructions: '', ...extra,
});
const DEFAULT: Workflow = {
  id: 'wf-default', space_id: 's1', name: 'Default', description: '', is_default: true, project_ids: ['p2'],
  steps: ['backlog', 'todo', 'in_progress', 'in_review', 'blocked', 'done', 'cancelled'].map((k) => step(k)),
  created_at: '', updated_at: '1',
};
const DELIVERY: Workflow = {
  id: 'wf-1', space_id: 's1', name: 'Delivery', description: '', is_default: false, project_ids: ['p1'],
  steps: [step('todo'), step('in_progress'),
    step('in_review', { handler: { type: 'employee', id: 'e1' }, instructions: 'Review', back_status_key: 'in_progress' }),
    step('done'), step('cancelled')],
  created_at: '', updated_at: '1',
};
const PROJECTS = [
  { id: 'p1', title: 'Chip', lead_type: 'member', lead_id: 'u-bob', workflow_id: 'wf-1' },
  { id: 'p2', title: 'Docs', lead_type: null, lead_id: null, workflow_id: null },
];

function serve() {
  api.get.mockImplementation(async (path: string) => {
    if (path === '/team/v1/spaces/s1/statuses') return STATUSES;
    if (path === '/team/v1/spaces/s1/workflows') return { workflows: [DEFAULT, DELIVERY], total: 2 };
    if (path === '/team/v1/spaces/s1/projects') return PROJECTS;
    if (path === '/team/v1/spaces/s1/employees') return [{ id: 'e1', name: 'Sentinel' }];
    if (path === '/team/v1/spaces/s1/members') return [{ user_id: 'u-bob', username: 'bob', display_name: 'Bob' }];
    throw new Error(`unexpected ${path}`);
  });
}

function openMenu(name: string) {
  const trigger = screen.getByRole('button', { name });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.keyDown(trigger, { key: 'Enter' });
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  Element.prototype.scrollIntoView ??= () => {};
  for (const fn of Object.values(api)) fn.mockReset();
  space.role = 'owner';
  space.myId = 'u-alice';
  serve();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('workflow model', () => {
  it('finds the next column skipping blocked and builds the save body', () => {
    expect(nextStatus([step('todo'), step('in_review'), step('blocked'), step('done')], 'in_review')).toBe('done');
    expect(nextStatus([step('todo', { next_status_key: 'done' }), step('qa'), step('done')], 'todo')).toBe('done');
    const draft = draftFrom(DELIVERY);
    expect(draft.backlog).toBe(false);
    draft.middle.push({ id: 'new:QA', new_name: 'QA', category: 'started' });
    draft.handoffs['todo'] = { handler: { type: 'member', id: 'u-bob' }, instructions: 'dropped', next_status_key: 'done' };
    expect(stepsBody(draft)).toEqual([
      { status_key: 'todo', handler: { type: 'member', id: 'u-bob' }, instructions: '' },
      { status_key: 'in_progress' },
      { status_key: 'in_review', handler: { type: 'employee', id: 'e1' }, instructions: 'Review', back_status_key: 'in_progress' },
      { new_status: { name: 'QA', category: 'started' } },
      { status_key: 'done' },
      { status_key: 'cancelled' },
    ]);
  });
});

describe('WorkflowsSettings', () => {
  it('lists workflows with their step chain and the status library', async () => {
    render(<MemoryRouter initialEntries={['/team/s1/settings?tab=workflows']}><WorkflowsSettings /></MemoryRouter>);
    expect(await screen.findByText('Delivery')).toBeTruthy();
    expect(screen.getByText('defaultName')).toBeTruthy();
    expect(screen.getAllByText('· Sentinel').length).toBe(1);
    expect(screen.getByText('statuses.title')).toBeTruthy();
    expect(screen.getByText('qa')).toBeTruthy();
  });

  it('creates a workflow from a template, creating its new status on save', async () => {
    api.post.mockResolvedValue({ ...DELIVERY, id: 'wf-new' });
    render(<MemoryRouter initialEntries={['/team/s1/settings?tab=workflows&workflow=new&template=content']}>
      <WorkflowsSettings />
    </MemoryRouter>);
    await waitFor(() => expect(screen.getAllByText('templates.content.statuses.drafting').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('button', { name: 'editor.create' }));
    await waitFor(() => expect(api.post).toHaveBeenCalled());
    const [path, body] = api.post.mock.calls[0]!;
    expect(path).toBe('/team/v1/spaces/s1/workflows');
    expect(body.name).toBe('templates.content.name');
    expect(body.steps.map((s: Record<string, unknown>) => s.status_key ?? (s.new_status as { name: string }).name)).toEqual([
      'backlog', 'todo', 'templates.content.statuses.drafting', 'templates.content.statuses.editing',
      'templates.content.statuses.scheduled', 'blocked', 'done', 'cancelled',
    ]);
  });

  it('asks for a mapping when saving removes a status issues still use', async () => {
    const plan = { required: [{ status_key: 'in_progress', issue_count: 2, suggested_status_key: 'todo' }],
      unchanged: [], total_issues: 2, affected_issues: 2 };
    api.patch
      .mockRejectedValueOnce(new TeamApiError('need mapping', 'workflow_status_mapping_required', 409, { plan }))
      .mockResolvedValueOnce(DELIVERY);
    render(<MemoryRouter initialEntries={['/team/s1/settings?tab=workflows&workflow=wf-1']}><WorkflowsSettings /></MemoryRouter>);
    // 内置状态显示中文名（statusName.*），不再是库里的英文名
    fireEvent.click(await screen.findByRole('button', { name: /^statusName\.in_progress/ }));
    fireEvent.click(screen.getByRole('button', { name: 'editor.remove' }));
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
    const confirm = await screen.findByRole('button', { name: 'mapping.confirmSaveCount' });
    fireEvent.click(confirm);
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(2));
    expect(api.patch.mock.calls[1]![1].status_mapping).toEqual({ in_progress: 'todo' });
  });

  it('is read-only for plain members', async () => {
    space.role = 'member';
    render(<MemoryRouter initialEntries={['/team/s1/settings?tab=workflows']}><WorkflowsSettings /></MemoryRouter>);
    await screen.findByText('Delivery');
    expect(screen.queryByRole('button', { name: /settings.new/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'statuses.add' })).toBeNull();
  });
});

describe('ProjectWorkflowRow', () => {
  it('lets the member project lead switch, mapping statuses the new workflow lacks', async () => {
    space.role = 'member';
    space.myId = 'u-bob';
    const plan = { required: [{ status_key: 'in_review', issue_count: 1, suggested_status_key: 'in_progress' }],
      unchanged: [{ status_key: 'todo', issue_count: 3 }], total_issues: 4, affected_issues: 1 };
    api.post.mockImplementation(async (_path: string, body: Record<string, unknown>) =>
      (body.dry_run ? { plan } : { updated_issues: 1 }));
    render(<MemoryRouter><ProjectWorkflowRow spaceId="s1" project={PROJECTS[0]!} /></MemoryRouter>);
    await screen.findByText('Delivery');
    openMenu('project.pickerTitle');
    fireEvent.click(await screen.findByText('defaultName'));
    fireEvent.click(await screen.findByRole('button', { name: 'mapping.confirmCount' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(2));
    expect(api.post.mock.calls[0]).toEqual(['/team/v1/projects/p1/workflow', { workflow_id: null, dry_run: true }]);
    expect(api.post.mock.calls[1]![1]).toEqual({ workflow_id: null, status_mapping: { in_review: 'in_progress' } });
  });

  it('is read-only for other members', async () => {
    space.role = 'member';
    space.myId = 'u-carol';
    render(<MemoryRouter><ProjectWorkflowRow spaceId="s1" project={PROJECTS[0]!} /></MemoryRouter>);
    await screen.findByText('Delivery');
    expect(screen.queryByRole('button', { name: 'project.pickerTitle' })).toBeNull();
  });
});

describe('WorkflowHandoffConfirm', () => {
  it('applies right away when the move hands nothing off', async () => {
    const onConfirm = vi.fn();
    const get = api.get.getMockImplementation()!;
    api.get.mockImplementation(async (path: string) => (path.includes('workflow-handoff')
      ? { handoff: false, from_status: 'todo', to_status: 'done', previous_assignee_type: null, previous_assignee_id: null,
        previous_runs: [] }
      : get(path)));
    render(<WorkflowHandoffConfirm spaceId="s1" issue={{ id: 'i1', identifier: 'S-1' }} toStatus="done"
      onCancel={() => {}} onConfirm={onConfirm} />);
    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith({ stopPreviousRuns: false }));
  });

  it('shows the receiver and stops the previous run by default', async () => {
    const onConfirm = vi.fn();
    const get = api.get.getMockImplementation()!;
    api.get.mockImplementation(async (path: string) => (path.includes('workflow-handoff')
      ? { handoff: true, workflow_name: 'Delivery', from_status: 'in_progress', to_status: 'in_review',
        handler_type: 'employee', handler_id: 'e1', previous_assignee_type: 'member', previous_assignee_id: 'u-bob',
        previous_runs: [{ run_id: 'r1', employee_id: 'e2', status: 'running', started_at: new Date().toISOString() }],
        brief: 'This project workflow' }
      : get(path)));
    render(<WorkflowHandoffConfirm spaceId="s1" issue={{ id: 'i1', identifier: 'S-1' }} toStatus="in_review"
      onCancel={() => {}} onConfirm={onConfirm} />);
    expect(await screen.findByText('confirm.reassignRun')).toBeTruthy();
    expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'confirm.briefToggle:Sentinel' }));
    expect(screen.getByText('This project workflow')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'confirm.confirm' }));
    expect(onConfirm).toHaveBeenCalledWith({ stopPreviousRuns: true });
  });
});

describe('StatusPicker with a project workflow', () => {
  const renderPicker = (onChange: (key: string, handoff?: { stopPreviousRuns: boolean }) => void) =>
    render(
      <IssueCatalogProvider spaceId="s1">
        <StatusPicker value="in_progress" projectId="p1" issue={{ id: 'i1', identifier: 'S-1' }} onChange={onChange} />
      </IssueCatalogProvider>,
    );

  it('offers only the workflow columns, in order, naming who each hands off to', async () => {
    renderPicker(() => {});
    fireEvent.click(await screen.findByRole('button', { name: 'field.status' }));
    await waitFor(() => expect(screen.getAllByRole('option').length).toBe(5));
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
      'statusName.todo', 'statusName.in_progress', 'statusName.in_reviewSentinel', 'statusName.done', 'statusName.cancelled',
    ]);
    expect(screen.getByText('Delivery')).toBeTruthy();
  });

  it('confirms the handoff before changing status, and changes plain columns directly', async () => {
    const onChange = vi.fn();
    const get = api.get.getMockImplementation()!;
    api.get.mockImplementation(async (path: string) => (path.includes('workflow-handoff')
      ? { handoff: true, workflow_name: 'Delivery', from_status: 'in_progress', to_status: 'in_review',
        handler_type: 'employee', handler_id: 'e1', previous_assignee_type: 'member', previous_assignee_id: 'u-bob',
        previous_runs: [] }
      : get(path)));
    renderPicker(onChange);
    fireEvent.click(await screen.findByRole('button', { name: 'field.status' }));
    fireEvent.click(await screen.findByRole('option', { name: /in_reviewSentinel/ }));
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'confirm.confirm' }));
    expect(onChange).toHaveBeenCalledWith('in_review', { stopPreviousRuns: false });

    fireEvent.click(screen.getByRole('button', { name: 'field.status' }));
    fireEvent.click(await screen.findByRole('option', { name: 'statusName.done' }));
    expect(onChange).toHaveBeenLastCalledWith('done');
  });
});

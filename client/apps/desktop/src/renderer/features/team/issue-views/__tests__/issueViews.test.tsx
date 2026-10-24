// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { post, get, patch, confirm } = vi.hoisted(() => ({
  post: vi.fn(),
  get: vi.fn(),
  patch: vi.fn(),
  confirm: vi.fn(),
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
vi.mock('../../api', async (orig) => ({
  ...((await orig()) as object),
  teamApi: { post, get, patch, del: vi.fn() },
}));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useOptionalConfirmDialog: () => ({ confirm, confirmThree: vi.fn() }),
}));
vi.mock('../../workflows/useIssueStatuses', () => ({
  useIssueStatuses: () => ({
    loaded: false,
    statuses: [],
    workflow: null,
    handlerLabel: () => '',
    handlerLabelFor: () => '',
  }),
}));

const STATUSES = [
  {
    id: '1',
    key: 'todo',
    name: 'Todo',
    category: 'unstarted',
    color: '#999',
    position: 1,
    is_system: true,
    archived_at: null,
  },
  {
    id: '2',
    key: 'in_progress',
    name: 'In Progress',
    category: 'started',
    color: '#f90',
    position: 2,
    is_system: true,
    archived_at: null,
  },
  {
    id: '3',
    key: 'cancelled',
    name: 'Cancelled',
    category: 'closed',
    color: '#999',
    position: 3,
    is_system: true,
    archived_at: null,
  },
];
const PROPS = [
  {
    id: 'p1',
    space_id: 's1',
    name: 'Env',
    type: 'select',
    description: '',
    config: { options: [{ id: 'o1', name: 'prod', color: '#f00' }] },
    position: 1,
    archived_at: null,
  },
];

vi.mock('../../issues/catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    spaceId: 's1',
    statuses: STATUSES,
    labels: [{ id: 'l1', space_id: 's1', name: 'bug', color: '#f00', description: '' }],
    properties: PROPS,
    members: [{ user_id: 'u1', role: 'owner', username: 'alice', display_name: 'Alice' }],
    employees: [],
    squads: [],
    projects: [{ id: 'pr1', title: 'Apollo', icon: '' }],
    loaded: true,
    me: { user_id: 'u1', role: 'owner', username: 'alice', display_name: 'Alice' },
    refresh: () => {},
    status: (k: string) => STATUSES.find((s) => s.key === k),
    actorName: (t: string, id: string) => (t === 'member' && id === 'u1' ? 'Alice' : ''),
  }),
}));

import { issueQuery } from '../../issues/useIssues';
import { IssuesView } from '../../issues/IssuesView';
import type { TeamIssue } from '../../issues/types';
import { BatchToolbar } from '../BatchToolbar';
import { FilterChipsBar } from '../FilterExtras';
import { ganttBars, ticks, dayNumber } from '../IssueGanttView';
import { buildLanes } from '../IssueSwimlaneView';
import { IssueTableView } from '../IssueTableView';
import {
  activeDimensions,
  clearDimension,
  configToFilters,
  DEFAULT_CONFIG,
  normalizeConfig,
  sortForColumn,
} from '../viewConfig';

function issue(id: string, extra: Partial<TeamIssue> = {}): TeamIssue {
  return {
    id,
    space_id: 's1',
    number: 1,
    identifier: `S-${id}`,
    title: `title ${id}`,
    description: '',
    status: 'todo',
    status_category: 'unstarted',
    status_name: 'todo',
    priority: 'none',
    assignee_type: null,
    assignee_id: null,
    creator_type: 'member',
    creator_id: 'u1',
    parent_id: null,
    stage: null,
    project_id: null,
    position: 0,
    start_date: null,
    due_date: null,
    properties: {},
    labels: [],
    revision: 1,
    last_activity_at: '',
    created_at: '2026-01-02T00:00:00Z',
    updated_at: '',
    ...extra,
  };
}

beforeEach(() => {
  for (const m of [post, get, patch, confirm]) m.mockReset();
  get.mockResolvedValue({ issues: [], total: 0 });
  localStorage.clear();
});
afterEach(cleanup);

describe('viewConfig', () => {
  it('normalizes legacy and partial configs', () => {
    expect(normalizeConfig({ mode: 'bogus', columns: ['status', 'title'] }).mode).toBe('list');
    expect(normalizeConfig({ columns: ['status', 'title'] }).columns).toEqual(['title', 'status']);
    expect(normalizeConfig({}).hidden_statuses).toEqual(['cancelled']);
    expect(normalizeConfig({ card: { labels: true } }).card).toMatchObject({
      labels: true,
      priority: true,
    });
  });

  it('turns the config into list query filters', () => {
    const f = configToFilters({
      ...DEFAULT_CONFIG,
      tab: 'employees',
      show_sub_issues: false,
      filters: { status: ['todo'], date: { field: 'updated', from: '2026-01-01' } },
    });
    expect(f).toMatchObject({
      status: ['todo'],
      assignee_types: ['employee', 'squad'],
      parent_id: 'none',
      updated_from: '2026-01-01',
    });
    expect(f).not.toHaveProperty('updated_to');
  });

  it('lists and clears filter dimensions one by one', () => {
    const filters = {
      status: ['todo'],
      priority: [],
      property: { p1: ['o1'] },
      date: { field: 'created' as const, to: '2026-02-01' },
    };
    expect(activeDimensions(filters)).toEqual(['status', 'property:p1', 'date']);
    expect(activeDimensions(clearDimension(filters, 'property:p1'))).toEqual(['status', 'date']);
    expect(clearDimension(filters, 'date').date).toBeNull();
  });

  it('header sort toggles direction on the same column and starts dates descending', () => {
    expect(sortForColumn({ ...DEFAULT_CONFIG, sort: 'title', direction: 'asc' }, 'title')).toEqual({
      sort: 'title',
      direction: 'desc',
    });
    expect(sortForColumn(DEFAULT_CONFIG, 'created_at')).toEqual({
      sort: 'created_at',
      direction: 'desc',
    });
    expect(sortForColumn(DEFAULT_CONFIG, 'property:p1')).toEqual({
      sort: 'property:p1',
      direction: 'asc',
    });
    expect(sortForColumn(DEFAULT_CONFIG, 'labels')).toBeNull();
  });

  it('issueQuery repeats property filters and passes date / working', () => {
    const q = issueQuery({
      property: { p1: ['o1', '__none__'] },
      created_from: '2026-01-01',
      working: true,
    });
    expect(q).toContain('property=p1%3Ao1');
    expect(q).toContain('property=p1%3A__none__');
    expect(q).toContain('created_from=2026-01-01');
    expect(q).toContain('working=true');
  });
});

describe('gantt and swimlanes', () => {
  it('builds bars from start/due, one-day bars for a single date, and keeps undated issues apart', () => {
    const { bars, undated } = ganttBars([
      issue('a', { start_date: '2026-01-01', due_date: '2026-01-05' }),
      issue('b', { due_date: '2026-01-03' }),
      issue('c', { start_date: '2026-01-09', due_date: '2026-01-07' }),
      issue('d'),
    ]);
    expect(bars.map((b) => b.end - b.start)).toEqual([4, 0, 2]);
    expect(undated.map((i) => i.id)).toEqual(['d']);
    const from = dayNumber('2026-01-01');
    expect(ticks(from, from + 13, 'week').map((t) => t.label)).toEqual(['01-05', '01-12']);
    expect(ticks(from, from + 40, 'month').map((t) => t.label)).toEqual(['2026-01', '2026-02']);
  });

  it('groups lanes by assignee with the no-assignee lane last', () => {
    const lanes = buildLanes(
      [
        issue('a'),
        issue('b', { assignee_type: 'member', assignee_id: 'u1' }),
        issue('c', { assignee_type: 'member', assignee_id: 'u1' }),
      ],
      'assignee',
    );
    expect(lanes.map((l) => [l.key, l.issues.length])).toEqual([
      ['member:u1', 2],
      ['none', 1],
    ]);
  });
});

describe('IssueTableView', () => {
  it('sorts from the header, selects rows, and renders custom property values', () => {
    const onConfig = vi.fn();
    const onSelect = vi.fn();
    render(
      <IssueTableView
        issues={[issue('a', { properties: { p1: 'o1' }, child_progress: { total: 2, done: 1 } })]}
        config={{
          ...DEFAULT_CONFIG,
          columns: ['title', 'status', 'child_progress', 'property:p1'],
        }}
        onConfig={onConfig}
        onOpen={() => {}}
        onEdit={() => {}}
        selected={new Set()}
        onSelect={onSelect}
      />,
    );
    fireEvent.click(screen.getByText('column.title'));
    expect(onConfig).toHaveBeenCalledWith({ sort: 'title', direction: 'asc' });
    expect(screen.getByText('prod')).toBeTruthy();
    expect(screen.getByText('1/2')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('selectIssue'));
    expect(onSelect).toHaveBeenCalledWith(['a'], true);
  });
});

describe('FilterChipsBar', () => {
  it('shows one chip per dimension and clears just that one', () => {
    const onChange = vi.fn();
    render(
      <FilterChipsBar
        filters={{ status: ['todo'], property: { p1: ['o1', '__none__'] } }}
        onChange={onChange}
        working
        onWorking={() => {}}
      />,
    );
    expect(document.querySelector('[data-filter-chip="property:p1"]')?.textContent).toContain(
      'prod, filter.noValue',
    );
    expect(document.querySelector('[data-filter-chip="working"]')).toBeTruthy();
    const clear = document.querySelector('[data-filter-chip="status"] button') as HTMLElement;
    fireEvent.click(clear);
    expect(onChange).toHaveBeenCalledWith({ status: [], property: { p1: ['o1', '__none__'] } });
  });
});

describe('BatchToolbar', () => {
  it('confirms before deleting and sends one batch-delete', async () => {
    confirm.mockResolvedValue(true);
    post.mockResolvedValue({
      results: [
        { issue_id: 'a', ok: true },
        { issue_id: 'b', ok: true },
      ],
    });
    const onDone = vi.fn();
    const onClear = vi.fn();
    render(<BatchToolbar spaceId="s1" selected={['a', 'b']} onClear={onClear} onDone={onDone} />);
    fireEvent.click(screen.getByText('batch.delete'));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/team/v1/spaces/s1/issues/batch-delete', {
        issue_ids: ['a', 'b'],
      }),
    );
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(onClear).toHaveBeenCalled();
    expect(onDone).toHaveBeenCalled();
  });

  it('does nothing when the delete is not confirmed, and reports partial failures', async () => {
    confirm.mockResolvedValue(false);
    render(<BatchToolbar spaceId="s1" selected={['a']} onClear={() => {}} onDone={() => {}} />);
    fireEvent.click(screen.getByText('batch.delete'));
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(post).not.toHaveBeenCalled();

    post.mockResolvedValue({ results: [{ issue_id: 'a', ok: false, error: 'nope' }] });
    fireEvent.click(screen.getByText('batch.priority'));
    fireEvent.click(await screen.findByText('priority.high'));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/team/v1/spaces/s1/issues/batch', {
        issue_ids: ['a'],
        fields: { priority: 'high' },
      }),
    );
    await screen.findByText('batch.partial');
  });
});

describe('IssuesView with saved views', () => {
  it('opens the view from ?view= and renders its mode and filters', async () => {
    get.mockImplementation(async (path: string) => {
      if (path.includes('/issue-views')) {
        return [
          {
            id: 'v1',
            space_id: 's1',
            user_id: 'u1',
            name: 'Mine',
            shared: false,
            position: 1,
            config: { scope: 'issues', mode: 'table', filters: { priority: ['high'] } },
          },
        ];
      }
      if (path.includes('/pins')) return [];
      return { issues: [issue('a', { priority: 'high' })], total: 1 };
    });
    render(
      <MemoryRouter initialEntries={['/team/s1/issues?view=v1']}>
        <IssuesView spaceId="s1" savedViews />
      </MemoryRouter>,
    );
    await screen.findByRole('table');
    await waitFor(() =>
      expect(get.mock.calls.some(([p]) => String(p).includes('priority=high'))).toBe(true),
    );
    expect(screen.getByRole('tab', { name: 'Mine' }).getAttribute('aria-selected')).toBe('true');
    // 改了配置 → 出现「保存」
    fireEvent.click(screen.getByRole('radio', { name: 'mode.gantt' }));
    await screen.findByText('save');
    patch.mockResolvedValue({
      id: 'v1',
      space_id: 's1',
      user_id: 'u1',
      name: 'Mine',
      shared: false,
      position: 1,
      config: {},
    });
    fireEvent.click(screen.getByText('save'));
    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(patch.mock.calls[0][0]).toBe('/team/v1/issue-views/v1');
    expect(patch.mock.calls[0][1].config).toMatchObject({
      mode: 'gantt',
      scope: 'issues',
      filters: { priority: ['high'] },
    });
  });
});

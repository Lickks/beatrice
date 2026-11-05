// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { teamQueryClient } from '../../query/client';
const { get, patch, del, confirm } = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn(), del: vi.fn(), confirm: vi.fn() }));

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { get, patch, del, post: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => ({ confirm, confirmThree: vi.fn() }) }));
vi.mock('../../workflows/useIssueStatuses', () => ({
  useIssueStatuses: () => ({ loaded: true, statuses: [], workflow: null, handlerLabel: () => '', isAllowed: () => true }),
}));

const STATUSES = [
  { id: '1', key: 'todo', name: 'Todo', category: 'unstarted', color: '#999', position: 1, is_system: true, archived_at: null },
  { id: '2', key: 'done', name: 'Done', category: 'done', color: '#0a0', position: 2, is_system: true, archived_at: null },
];
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    spaceId: 's1',
    statuses: STATUSES,
    labels: [],
    properties: [],
    members: [],
    employees: [],
    squads: [],
    projects: [],
    // 我是普通成员 u1，这里的任务是我建的，所以能删
    me: { user_id: 'u1', role: 'member', username: 'me', display_name: 'me', avatar: '' },
    loaded: true,
    refresh: () => {},
    status: (k: string) => STATUSES.find((s) => s.key === k),
    actorName: () => '',
  }),
}));

import { useContextMenu } from '../../components/contextMenu';
import { localDate } from '../../wakeups/model';
import { IssueBoardView, IssueRow } from '../IssueViews';
import type { TeamIssue } from '../types';

function issue(over: Partial<TeamIssue> = {}): TeamIssue {
  return {
    id: 'a', space_id: 's1', number: 1, identifier: 'S-1', title: 'old title', description: '', status: 'todo',
    status_category: 'unstarted', status_name: 'Todo', priority: 'none', assignee_type: null, assignee_id: null,
    creator_type: 'member', creator_id: 'u1', parent_id: null, stage: null, project_id: null, position: 1,
    start_date: null, due_date: null, properties: {}, labels: [], revision: 3, last_activity_at: '', created_at: '', updated_at: '',
    ...over,
  };
}

beforeEach(() => {
  teamQueryClient.clear();
  get.mockReset().mockResolvedValue([]);
  patch.mockReset().mockResolvedValue({});
  del.mockReset().mockResolvedValue({});
  confirm.mockReset().mockResolvedValue(true);
});
afterEach(cleanup);

const rightClick = (el: Element) => fireEvent.contextMenu(el, { clientX: 20, clientY: 20 });

describe('issue context menu', () => {
  it('right-clicking a list row offers the issue actions and changes priority', async () => {
    render(<IssueRow issue={issue()} onOpen={() => {}} />);
    rightClick(document.querySelector('[data-issue-id="a"]')!);
    const menu = await screen.findByTestId('team-context-menu');
    // 隐形锚点要拿到 Radix 给触发器的属性（含 ref），不然菜单量不到位置、停在窗口外
    expect(document.querySelector('span.fixed.size-px[data-state="open"]')).not.toBeNull();
    for (const label of ['menu.rename', 'field.status', 'field.priority', 'field.assignee', 'field.startDate', 'field.dueDate', 'detail.pin', 'menu.relations', 'detail.delete'])
      expect(menu.textContent).toContain(label);
    fireEvent.click(screen.getByText('field.priority'));
    fireEvent.click(await screen.findByText('priority.high'));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/team/v1/issues/a', { priority: 'high' }));
  });

  it('right-clicking a board card renames the issue', async () => {
    render(<IssueBoardView issues={[issue()]} onOpen={() => {}} onMove={() => {}} reorderable={false} />);
    rightClick(document.querySelector('[data-issue-id="a"]')!);
    fireEvent.click(await screen.findByText('menu.rename'));
    const input = await screen.findByRole('textbox', { name: 'field.title' });
    fireEvent.change(input, { target: { value: 'new title' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/team/v1/issues/a', { title: 'new title', expected_revision: 3 }));
  });

  it('sets a due date, moves status, removes the parent and deletes after confirming', async () => {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    render(<IssueRow issue={issue({ parent_id: 'p1' })} onOpen={() => {}} />);
    const row = document.querySelector('[data-issue-id="a"]')!;

    rightClick(row);
    fireEvent.click(await screen.findByText('field.dueDate'));
    fireEvent.click(await screen.findByText('menu.tomorrow'));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/team/v1/issues/a', { due_date: localDate(tomorrow) }));

    rightClick(row);
    fireEvent.click(await screen.findByText('field.status'));
    fireEvent.click(await screen.findByText('statusName.done'));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/team/v1/issues/a', { status: 'done' }));

    rightClick(row);
    fireEvent.click(await screen.findByText('menu.relations'));
    fireEvent.click(await screen.findByText('menu.removeParent'));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/team/v1/issues/a', { parent_id: null }));

    rightClick(row);
    fireEvent.click(await screen.findByText('detail.delete'));
    await waitFor(() => expect(del).toHaveBeenCalledWith('/team/v1/issues/a'));
  });
});

function Probe() {
  const ctx = useContextMenu();
  return (
    <div data-testid="area" onContextMenu={ctx.onContextMenu}>
      <input aria-label="field" />
      <span>text</span>
      {ctx.menu(<span>item</span>)}
    </div>
  );
}

describe('useContextMenu', () => {
  it('opens at the pointer, but leaves inputs to the system menu', async () => {
    render(<Probe />);
    expect(fireEvent.contextMenu(screen.getByRole('textbox', { name: 'field' }))).toBe(true);
    expect(screen.queryByTestId('team-context-menu')).toBeNull();
    expect(fireEvent.contextMenu(screen.getByText('text'))).toBe(false);
    expect((await screen.findByTestId('team-context-menu')).textContent).toBe('item');
  });
});

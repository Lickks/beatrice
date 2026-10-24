// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), del: vi.fn(), patch: vi.fn(), openBlob: vi.fn() }));
const nav = vi.hoisted(() => vi.fn());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}|${Object.values(o).join('|')}` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('react-router-dom', async (orig) => ({ ...(await orig<typeof import('react-router-dom')>()), useNavigate: () => nav }));
vi.mock('../../api', async (orig) => ({ ...(await orig<typeof import('../../api')>()), teamApi: api }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../catalog', async (orig) => ({
  ...(await orig<typeof import('../catalog')>()),
  useIssueCatalog: () => ({
    status: () => undefined,
    actorName: (t: string, id: string) => (t === 'member' && id === 'u1' ? 'Alice' : ''),
  }),
}));

import { DeliverablesSection } from '../detail/DeliverablesSection';
import { DuplicatesSection } from '../detail/DuplicatesSection';
import type { TeamIssue } from '../types';

const issue = (id: string, n: number, title: string, over: Partial<TeamIssue> = {}) =>
  ({ id, space_id: 's1', identifier: `ACM-${n}`, title, status: 'todo', status_category: 'unstarted',
     creator_type: 'member', creator_id: 'u1', revision: 1, ...over }) as TeamIssue;
const ME = issue('i1', 1, 'Me');

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  for (const fn of [...Object.values(api), nav]) fn.mockReset();
});
afterEach(cleanup);

const wrap = (ui: React.ReactElement) => render(<MemoryRouter>{ui}</MemoryRouter>);

describe('DuplicatesSection', () => {
  it('shows the original with an unmark action', async () => {
    api.get.mockResolvedValue({ duplicate_of: issue('i9', 9, 'Original', { status: 'done', status_category: 'done' }), duplicates: [] });
    const onChange = vi.fn();
    wrap(<DuplicatesSection issue={{ ...ME, status: 'cancelled' }} onChange={onChange} />);
    const row = await screen.findByTestId('duplicate-of');
    expect(within(row).getByText('Original')).toBeTruthy();
    expect(screen.queryByText('relations.markDuplicate')).toBeNull();
    fireEvent.click(within(row).getByText('relations.unmark'));
    expect(onChange).toHaveBeenCalledWith({ status: 'todo' });
  });

  it('lists duplicates of this issue with the reporter', async () => {
    api.get.mockResolvedValue({ duplicate_of: null, duplicates: [issue('i5', 5, 'Same bug', { status: 'cancelled' })] });
    wrap(<DuplicatesSection issue={ME} onChange={vi.fn()} />);
    expect(await screen.findByText('Same bug')).toBeTruthy();
    expect(screen.getByText('A')).toBeTruthy(); // Alice 的头像
    expect(screen.queryByText('relations.markDuplicate')).toBeNull();
  });

  it('marks as a duplicate of a searched issue', async () => {
    api.get.mockImplementation(async (path: string) =>
      path.endsWith('/duplicates') ? { duplicate_of: null, duplicates: [] } : { issues: [ME, issue('i7', 7, 'Seven')] },
    );
    const onChange = vi.fn();
    wrap(<DuplicatesSection issue={ME} onChange={onChange} />);
    fireEvent.click(await screen.findByText('relations.markDuplicate'));
    fireEvent.click(await screen.findByRole('option', { name: /Seven/ }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({ duplicate_of_issue_id: 'i7' }));
  });
});

describe('DeliverablesSection', () => {
  it('renders nothing when there are no deliverables', async () => {
    api.get.mockResolvedValue({ files: [], branches: [] });
    const { container } = wrap(<DeliverablesSection issueId="i1" />);
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    expect(container.querySelector('section')).toBeNull();
  });

  it('lists the latest version of each file and the run branches', async () => {
    const att = (id: string, name: string) => ({ id, blob_id: `b-${id}`, filename: name, size_bytes: 2048, content_type: 'text/plain', created_at: '' });
    api.get.mockResolvedValue({
      files: [{ key: 'k1', latest: att('a2', 'report.md'), versions: [att('a1', 'report.md'), att('a2', 'report.md')] }],
      branches: [{ branch_name: 'agent/eve/ACM-1', run_id: 'r1', status: 'completed', employee_id: 'e1', employee_name: 'Eve', at: '' }],
    });
    api.openBlob.mockResolvedValue(undefined);
    wrap(<DeliverablesSection issueId="i1" />);
    fireEvent.click(await screen.findByText('report.md'));
    expect(api.openBlob).toHaveBeenCalledWith('b-a2', 'report.md');
    expect(screen.getByText('deliverables.version|2')).toBeTruthy();
    expect(screen.getByText('agent/eve/ACM-1')).toBeTruthy();
    expect(screen.getByText('Eve')).toBeTruthy();
  });
});

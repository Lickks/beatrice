// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { post, get, toastSuccess } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), toastSuccess: vi.fn() }));

const navigate = vi.hoisted(() => vi.fn());
vi.mock('react-router-dom', async (orig) => ({ ...((await orig()) as object), useNavigate: () => navigate }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post, get, patch: vi.fn() } }));
vi.mock('@/lib/toast', () => ({ toast: { success: toastSuccess, error: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: () => null }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => ({ confirmThree: vi.fn() }) }));
vi.mock('../../useTeamMe', () => ({ useTeamMe: () => ({ id: 'u1', username: 'alice', display_name: 'Alice' }) }));
vi.mock('../../workflows/useIssueStatuses', () => ({
  useIssueStatuses: () => ({ loaded: false, statuses: [], workflow: null, handlerLabel: () => '', handlerLabelFor: () => '' }),
}));
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    actorAvatar: () => undefined,
    spaceId: 's1',
    statuses: [],
    labels: [],
    properties: [],
    members: [],
    employees: [
      { id: 'e0', name: 'Locked', avatar: '', owner_id: 'u2', archived_at: null, can_invoke: false },
      { id: 'e1', name: 'Eve', avatar: '', owner_id: 'u1', archived_at: null, can_invoke: true },
    ],
    squads: [],
    projects: [],
    loaded: true,
    refresh: () => {},
    status: () => undefined,
    actorName: (_t: string, id: string) => ({ e0: 'Locked', e1: 'Eve' })[id] ?? '',
  }),
}));

import { TeamApiError } from '../../api';
import { CreateIssueDialog } from '../CreateIssueDialog';

// 编辑器聚焦会量光标位置，jsdom 没有布局
const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
for (const proto of [Range.prototype, Element.prototype] as unknown as Record<string, unknown>[]) {
  proto.getClientRects ??= () => [];
  proto.getBoundingClientRect ??= () => rect;
}

beforeEach(() => {
  post.mockReset();
  get.mockReset();
  toastSuccess.mockReset();
  get.mockResolvedValue({ issues: [], total: 0 });
  localStorage.clear();
});
afterEach(cleanup);

function toAgentWith(title: string) {
  fireEvent.change(screen.getByLabelText('field.title'), { target: { value: title } });
  fireEvent.click(screen.getByText('quick.toAgent'));
}

describe('create with a digital employee', () => {
  it('starts manual, switches with the title carried over, and hands off to the first usable employee', async () => {
    post.mockResolvedValue({ run_id: 'r1' });
    const onOpenChange = vi.fn();
    const onCreated = vi.fn();
    render(<CreateIssueDialog spaceId="s1" open onOpenChange={onOpenChange} onCreated={onCreated} />);
    expect(screen.getByText('create.title')).toBeTruthy();
    toAgentWith('Fix the slow inbox');
    expect(screen.getByText('quick.title')).toBeTruthy();
    expect(screen.queryByLabelText('field.title')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'quick.submit' }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    const [path, body] = post.mock.calls[0];
    expect(path).toBe('/team/v1/spaces/s1/issues/quick-create');
    expect(body).toMatchObject({ employee_id: 'e1', prompt: 'Fix the slow inbox' });
    expect(body).not.toHaveProperty('priority', 'none');
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('quick.sent', expect.anything()));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onCreated).not.toHaveBeenCalled();
  });

  it('remembers the last mode, except when opened from a board column', () => {
    const { rerender } = render(<CreateIssueDialog spaceId="s-mode" open onOpenChange={() => {}} />);
    toAgentWith('x');
    rerender(<CreateIssueDialog spaceId="s-mode" open={false} onOpenChange={() => {}} />);
    rerender(<CreateIssueDialog spaceId="s-mode" open onOpenChange={() => {}} />);
    expect(screen.getByText('quick.title')).toBeTruthy();
    rerender(<CreateIssueDialog spaceId="s-mode" open={false} onOpenChange={() => {}} />);
    rerender(<CreateIssueDialog spaceId="s-mode" open onOpenChange={() => {}} defaults={{ status: 'backlog' }} />);
    expect(screen.getByText('create.title')).toBeTruthy();
    // 切回手动：那段话成了描述，模式也记住
    rerender(<CreateIssueDialog spaceId="s-mode" open={false} onOpenChange={() => {}} />);
    rerender(<CreateIssueDialog spaceId="s-mode" open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByText('quick.toManual'));
    expect(screen.getByText('create.title')).toBeTruthy();
    expect(localStorage.getItem('beatrice.team.createIssueMode')).toBe('manual');
  });

  it('switching to the employee mode and back never makes that employee the manual assignee', () => {
    const { rerender } = render(<CreateIssueDialog spaceId="s-assignee" open onOpenChange={() => {}} />);
    const assignee = () => screen.getByRole('button', { name: 'field.assignee' }).textContent;
    expect(assignee()).toContain('assignee.none');
    // 数字员工模式默认选上 Eve，切回手动：负责人仍是无
    toAgentWith('x');
    expect(screen.getByRole('button', { name: 'quick.actor' }).textContent).toContain('Eve');
    fireEvent.click(screen.getByText('quick.toManual'));
    expect(assignee()).toContain('assignee.none');
    // 停在数字员工模式关掉，下次打开再切回手动：也不串
    fireEvent.click(screen.getByText('quick.toAgent'));
    rerender(<CreateIssueDialog spaceId="s-assignee" open={false} onOpenChange={() => {}} />);
    rerender(<CreateIssueDialog spaceId="s-assignee" open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByText('quick.toManual'));
    expect(assignee()).toContain('assignee.none');
  });

  it('shows why an unavailable employee cannot take it and keeps the dialog open', async () => {
    post.mockRejectedValue(new TeamApiError('offline', 'agent_unavailable', 422));
    const onOpenChange = vi.fn();
    render(<CreateIssueDialog spaceId="s1" open onOpenChange={onOpenChange} />);
    toAgentWith('Do it');
    fireEvent.click(await screen.findByRole('button', { name: 'quick.submit' }));
    expect(await screen.findByText('quick.unavailable')).toBeTruthy();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });
});

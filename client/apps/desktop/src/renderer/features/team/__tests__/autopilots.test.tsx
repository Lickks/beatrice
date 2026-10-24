// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() }));
const confirm = vi.hoisted(() => vi.fn(async () => true));
const navigate = vi.hoisted(() => vi.fn());
// 稳定的 t（和真 i18next 一样），否则依赖 t 的 effect 每次渲染都会重跑
const i18n = vi.hoisted(() => ({
  t: (k: string, o?: Record<string, unknown>) => (o?.defaultValue as string) ?? k,
  i18n: { language: 'en' },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => i18n,
}));
vi.mock('react-router-dom', async (orig) => ({
  ...(await orig<typeof import('react-router-dom')>()),
  useNavigate: () => navigate,
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'awb:bob' } }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));
vi.mock('../nav', async (orig) => ({ ...(await orig<typeof import('../nav')>()), useTeamSpaceId: () => 's1' }));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));

import { fromCron, rememberTokens, toCron } from '../autopilots/autopilotData';
import { AutopilotDetailPage } from '../pages/AutopilotDetailPage';
import { AutopilotsPage } from '../pages/AutopilotsPage';

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const member = (username: string, role: string) => ({
  space_id: 's1', user_id: `u-${username}`, username, display_name: username.toUpperCase(), role, kind: 'human',
  created_at: '2026-10-01T00:00:00Z',
});
const trigger = (over: Record<string, unknown>) => ({
  id: 'tr1', autopilot_id: 'a1', kind: 'schedule', enabled: true, label: '', cron_expression: '0 9 * * *',
  timezone: 'Asia/Shanghai', next_run_at: '2026-10-25T01:00:00Z', last_fired_at: null, has_webhook_token: false,
  webhook_token_hint: null, has_signing_secret: false, signing_secret_hint: null, event_filters: [], created_at: '', ...over,
});
const autopilot = (over: Record<string, unknown> = {}) => ({
  id: 'a1', space_id: 's1', title: 'Digest', description: 'Do it', assignee_type: 'employee', assignee_id: 'e1',
  assignee_name: 'Bot', status: 'active', pause_reason: null, execution_mode: 'run_only', issue_title_template: null,
  project_id: null, project_title: null, subscribers: [], collaborators: [], created_by: 'u-bob', creator_name: 'BOB',
  triggers: [trigger({})], next_run_at: '2026-10-25T01:00:00Z', last_run_at: null, last_run_status: null,
  created_at: '2026-10-01T00:00:00Z', updated_at: '', can_write: true, can_manage_access: true, ...over,
});

function serve(routes: Record<string, unknown>) {
  api.get.mockImplementation(async (path: string) => {
    if (path === '/team/v1/spaces/s1') return { id: 's1', name: 'Chip', role: 'member' };
    if (path === '/team/v1/spaces/s1/members') return [member('alice', 'owner'), member('bob', 'member')];
    if (path === '/team/v1/spaces/s1/employees') return [{ id: 'e1', name: 'Bot', avatar: '', owner_id: 'u-bob', can_invoke: true, archived_at: null }];
    if (path === '/team/v1/spaces/s1/squads' || path === '/team/v1/spaces/s1/projects') return [];
    if (path in routes) return routes[path];
    throw new Error(`unexpected ${path}`);
  });
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  Element.prototype.scrollIntoView ??= () => {};
  (window as unknown as { electronAPI: unknown }).electronAPI = { awb: { get: async () => ({ controlPlaneUrl: 'http://cp.test:8787/' }) } };
  for (const fn of [...Object.values(api), navigate]) fn.mockReset();
  api.post.mockImplementation(async (path: string) => {
    if (path.endsWith('/cron-preview')) return { next_runs: ['2026-10-25T01:00:00Z', '2026-10-26T01:00:00Z'] };
    throw new Error(`unexpected POST ${path}`);
  });
  confirm.mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('schedule mapping', () => {
  it('round-trips common schedules and leaves the rest as custom cron', () => {
    for (const cron of ['30 9 * * *', '0 10 * * 1-5', '0 17 * * 1', '0 8 15 * *', '5 * * * *']) {
      expect(toCron(fromCron(cron))).toBe(cron);
    }
    expect(fromCron('*/30 * * * *').mode).toBe('custom');
    expect(fromCron('0 9 * * 1,3').mode).toBe('custom');
  });
});

describe('AutopilotsPage', () => {
  it('offers templates when empty and creates from one with a schedule trigger', async () => {
    serve({ '/team/v1/spaces/s1/autopilots': [] });
    render(<MemoryRouter><AutopilotsPage /></MemoryRouter>);
    fireEvent.click(await screen.findByText('templates.daily_news.title'));
    const dialog = await screen.findByRole('dialog');
    expect((within(dialog).getByLabelText('dialog.name') as HTMLInputElement).value).toBe('templates.daily_news.title');
    expect((within(dialog).getByLabelText('dialog.runbook') as HTMLTextAreaElement).value).toBe('templates.daily_news.prompt');
    expect((within(dialog).getByLabelText('schedule.cron') as HTMLInputElement).value).toBe('0 9 * * *');
    expect((await within(dialog).findAllByText(/2026/)).length).toBe(2);
    fireEvent.change(within(dialog).getByLabelText('dialog.assignee'), { target: { value: 'employee:e1' } });
    fireEvent.click(within(dialog).getByRole('radio', { name: 'mode.run_only' }));
    api.post.mockImplementationOnce(async () => autopilot());
    fireEvent.click(within(dialog).getByRole('button', { name: 'dialog.create' }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/team/s1/autopilots/a1'));
    const [, body] = api.post.mock.calls.find(([p]) => p === '/team/v1/spaces/s1/autopilots')!;
    expect(body).toMatchObject({
      title: 'templates.daily_news.title', assignee_type: 'employee', assignee_id: 'e1', execution_mode: 'run_only',
      triggers: [{ kind: 'schedule', cron_expression: '0 9 * * *' }],
    });
  });

  it('lists autopilots and has an autopilots / wakeups tab switch', async () => {
    serve({ '/team/v1/spaces/s1/autopilots': [autopilot()] });
    render(<MemoryRouter><AutopilotsPage /></MemoryRouter>);
    const row = (await screen.findByText('Digest')).closest('tr')!;
    expect(within(row).getByText('Bot')).toBeTruthy();
    expect(within(row).getByText('mode.run_only')).toBeTruthy();
    expect(within(row).getByText('status.active')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: 'page.tabWakeups' }));
    expect(await screen.findByTestId('workspace-wakeups')).toBeTruthy();
  });
});

function renderDetail() {
  return render(
    <MemoryRouter initialEntries={['/team/s1/autopilots/a1']}>
      <Routes><Route path="/team/:spaceId/autopilots/:autopilotId" element={<AutopilotDetailPage />} /></Routes>
    </MemoryRouter>,
  );
}

describe('AutopilotDetailPage', () => {
  it('masks the webhook URL, reveals it when the token is known, and runs / pauses', async () => {
    const hook = trigger({ id: 'tr2', kind: 'webhook', cron_expression: null, timezone: null, next_run_at: null,
      has_webhook_token: true, webhook_token_hint: 'WXYZ' });
    rememberTokens([{ ...hook, webhook_token: 'awt_secretWXYZ' } as never]);
    serve({
      '/team/v1/autopilots/a1': autopilot({ triggers: [trigger({}), hook] }),
      '/team/v1/autopilots/a1/runs': [{ id: 'r1', source: 'manual', status: 'running', run_id: 'x', run_status: 'queued',
        triggered_at: '2026-10-24T00:00:00Z', issue_id: null, failure_reason: null }],
    });
    renderDetail();
    const url = await screen.findByRole('button', { name: 'webhook.url' });
    await waitFor(() => expect(url.textContent).toBe('http://cp.test:8787/team/hooks/autopilots/awt_••••WXYZ'));
    fireEvent.click(screen.getByRole('button', { name: 'webhook.show' }));
    expect(url.textContent).toBe('http://cp.test:8787/team/hooks/autopilots/awt_secretWXYZ');
    expect(screen.getByText('source.manual')).toBeTruthy();

    api.post.mockImplementationOnce(async () => ({ id: 'r2', status: 'running' }));
    fireEvent.click(screen.getByRole('button', { name: 'detail.runNow' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/autopilots/a1/trigger'));
    api.patch.mockResolvedValue({});
    fireEvent.click(screen.getByRole('button', { name: 'detail.pause' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/autopilots/a1', { status: 'paused' }));
  });

  it('hides reveal / copy for a webhook whose token is not known in this session', async () => {
    const hook = trigger({ id: 'tr9', kind: 'webhook', cron_expression: null, timezone: null, has_webhook_token: true,
      webhook_token_hint: 'AAAA' });
    serve({ '/team/v1/autopilots/a1': autopilot({ triggers: [hook] }), '/team/v1/autopilots/a1/runs': [] });
    renderDetail();
    expect(await screen.findByText('webhook.onlyOnce')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'webhook.copy' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('deletes after confirming and goes back to the list', async () => {
    serve({ '/team/v1/autopilots/a1': autopilot(), '/team/v1/autopilots/a1/runs': [] });
    api.del.mockResolvedValue({});
    renderDetail();
    fireEvent.click(await screen.findByRole('button', { name: 'detail.delete' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/autopilots/a1'));
    expect(confirm).toHaveBeenCalled();
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/team/s1/autopilots'));
  });
});

describe('AutopilotDetailPage deliveries', () => {
  it('replays a webhook delivery but not a rejected or still-queued one', async () => {
    const hook = trigger({ id: 'tr2', kind: 'webhook', cron_expression: null, timezone: null, has_webhook_token: true,
      webhook_token_hint: 'WXYZ' });
    const delivery = (over: Record<string, unknown>) => ({ source: 'webhook', event: 'ping', run_id: null,
      run_status: null, triggered_at: '2026-10-24T00:00:00Z', issue_id: null, failure_reason: null, dedupe_key: null, ...over });
    serve({
      '/team/v1/autopilots/a1': autopilot({ triggers: [hook] }),
      '/team/v1/autopilots/a1/runs': [
        delivery({ id: 'd1', status: 'completed', run_id: 'x', run_status: 'completed' }),
        delivery({ id: 'd2', status: 'rejected', failure_reason: 'invalid_signature' }),
        delivery({ id: 'd3', status: 'running', run_id: 'y', run_status: 'queued' }),
      ],
    });
    api.post.mockImplementation(async () => ({ id: 'd4', status: 'running' }));
    renderDetail();
    const buttons = await screen.findAllByRole('button', { name: 'detail.replay' });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]);
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/autopilots/a1/runs/d1/replay'));
  });
});

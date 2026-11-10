// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() }));
const confirm = vi.hoisted(() => vi.fn());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../api', async (orig) => ({ ...(await orig<typeof import('../../api')>()), teamApi: api }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm }) }));

import { teamQueryClient } from '../../query/client';
import { EmployeeChannelsTab } from '../EmployeeChannelsTab';

const CONFIG = {
  enabled: true,
  types: [
    { type: 'dingtalk', callback_url: '', fields: [{ key: 'app_key', secret: false, min_len: 1 }, { key: 'app_secret', secret: true, min_len: 1 }] },
    { type: 'weaver', callback_url: 'http://cp.test/team/hooks/weaver/callback', fields: [{ key: 'robot_token', secret: true, min_len: 1 }, { key: 'callback_secret', secret: true, min_len: 8 }] },
  ],
};
const DING = {
  id: 'tchi1', space_id: 's1', employee_id: 'e1', channel_type: 'dingtalk', config: { app_key: 'ak-1' }, bot_name: '',
  installer_id: 'u1', created_at: '2026-11-09T00:00:00Z', connection: { state: 'connected', error: '' }, can_manage: true,
};

function serve(installs: unknown[]) {
  api.get.mockImplementation((path: string) =>
    Promise.resolve(path === '/team/v1/channels/config' ? CONFIG : path.endsWith('/channels') ? installs : []));
}

beforeEach(() => teamQueryClient.clear());
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('员工详情 · 集成', () => {
  it('连上的平台显示状态和断开，没连的平台可以填凭证连接', async () => {
    serve([DING]);
    api.post.mockResolvedValue({ ...DING, id: 'tchi2', channel_type: 'weaver', config: {} });
    render(<EmployeeChannelsTab spaceId="s1" employeeId="e1" canManage archived={false} />);
    const ding = await screen.findByTestId('channel-dingtalk');
    await waitFor(() => expect(ding.textContent).toContain('state.connected'));
    expect(ding.textContent).toContain('AppKey ak-1');
    const weaver = screen.getByTestId('channel-weaver');
    expect(weaver.textContent).toContain('notConnected');
    expect(weaver.textContent).toContain('connectHint.weaver');

    fireEvent.click(screen.getByRole('button', { name: 'connect' }));
    await waitFor(() => expect(document.querySelectorAll('form input')).toHaveLength(2));
    // 泛微：把要填进 E10 机器人的回调地址给出来
    expect(screen.getByTestId('channel-callback-url').textContent).toContain('http://cp.test/team/hooks/weaver/callback');
    const inputs = document.querySelectorAll('form input');
    fireEvent.change(inputs[0], { target: { value: 'rt-1' } });
    fireEvent.change(inputs[1], { target: { value: 'short' } });
    const formButton = [...document.querySelectorAll('form button[type="submit"]')][0] as HTMLButtonElement;
    expect(formButton.disabled).toBe(true); // 回调密钥不足 8 位
    fireEvent.change(inputs[1], { target: { value: 'callback-secret' } });
    expect(formButton.disabled).toBe(false);
    fireEvent.click(formButton);
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/employees/e1/channels', {
      channel_type: 'weaver', config: { robot_token: 'rt-1', callback_secret: 'callback-secret' },
    }));
  });

  it('断开要先确认；不能管理时没有连接和断开按钮', async () => {
    serve([DING]);
    confirm.mockResolvedValue(true);
    api.del.mockResolvedValue({});
    render(<EmployeeChannelsTab spaceId="s1" employeeId="e1" canManage archived={false} />);
    await screen.findByText('AppKey ak-1', { exact: false });
    fireEvent.click(screen.getByRole('button', { name: 'disconnect' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/channels/tchi1'));
    expect(confirm).toHaveBeenCalledOnce();

    cleanup();
    teamQueryClient.clear();
    serve([{ ...DING, can_manage: false }]);
    render(<EmployeeChannelsTab spaceId="s1" employeeId="e1" canManage={false} archived={false} />);
    await screen.findByText('AppKey ak-1', { exact: false });
    expect(screen.queryByRole('button', { name: 'disconnect' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'connect' })).toBeNull();
  });
});

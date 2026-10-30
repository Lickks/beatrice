// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));

vi.mock('react-i18next', async (orig) => ({
  ...(await orig<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));
vi.mock('../nav', () => ({ useTeamSpaceId: () => 's1' }));

import { NotificationsSettings } from '../pages/settings/NotificationsSettings';
import { teamQueryClient } from '../query/client';

beforeEach(() => {
  teamQueryClient.clear();
  api.get.mockReset();
  api.put.mockReset();
  api.put.mockResolvedValue({});
});
afterEach(cleanup);

describe('设置·通知', () => {
  it('取不到设置时显示失败态、开关禁用，不拿空设置当全开', async () => {
    api.get.mockRejectedValue(new Error('boom'));
    render(<NotificationsSettings />);
    await screen.findByRole('button', { name: 'state.retry' }, { timeout: 4000 });
    expect(screen.getByRole('switch', { name: 'settings.groups.comments.label' })).toHaveProperty('disabled', true);
    expect(api.put).not.toHaveBeenCalled();
  });

  it('切换一项时保留已有的其他静音项（PUT 是整份覆盖）', async () => {
    api.get.mockResolvedValue({ preferences: { mentions: 'muted' } });
    render(<NotificationsSettings />);
    const comments = await screen.findByRole('switch', { name: 'settings.groups.comments.label' });
    await waitFor(() => expect(comments).toHaveProperty('disabled', false));
    fireEvent.click(comments);
    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith('/team/v1/spaces/s1/notification-preferences', {
        preferences: { mentions: 'muted', comments: 'muted' },
      }),
    );
  });
});

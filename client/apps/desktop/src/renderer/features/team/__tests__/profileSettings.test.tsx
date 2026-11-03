// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}(${Object.values(o).join(',')})` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'awb:bob', name: 'Bob', avatar: 'data:image/png;base64,AA' } }) }));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));

import { toast } from '@/lib/toast';
import { localTimezone } from '../autopilots/autopilotData';
import { ProfileSettings } from '../pages/settings/ProfileSettings';
import { setPreferredTimezone, systemTimezone, teamTimezone } from '../timezone';
import { dayKeys } from '../usage/model';
import { formatTime } from '../wakeups/model';

afterEach(() => {
  cleanup();
  setPreferredTimezone('');
  vi.clearAllMocks();
});

describe('时区偏好（照 Multica useViewingTimezone）', () => {
  it('没选跟随系统；选了就用于唤醒时间、用量分天和新建自动化的默认时区', () => {
    expect(teamTimezone()).toBe(systemTimezone());
    // 2026-10-27 20:30Z：东京已是 28 日 05:30，洛杉矶还是 27 日 13:30
    const now = new Date('2026-10-27T20:30:00Z');
    setPreferredTimezone('Asia/Tokyo');
    expect(teamTimezone()).toBe('Asia/Tokyo');
    expect(localTimezone()).toBe('Asia/Tokyo');
    expect(dayKeys(2, now)).toEqual(['2026-10-27', '2026-10-28']);
    vi.useFakeTimers({ now });
    try {
      expect(formatTime('2026-10-27T21:00:00Z', 'en-GB')).toBe('06:00');
      setPreferredTimezone('America/Los_Angeles');
      expect(dayKeys(2, now)).toEqual(['2026-10-26', '2026-10-27']);
      expect(formatTime('2026-10-27T21:00:00Z', 'en-GB')).toBe('14:00');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ProfileSettings', () => {
  it('「关于你」失焦保存、超 2000 字不保存；时区选了就存，偏好跟着变', async () => {
    api.get.mockResolvedValue({ id: 'u-bob', username: 'bob', display_name: 'Bob', profile_description: '', timezone: '' });
    api.patch.mockImplementation(async (_p: string, body: Record<string, string>) => ({
      id: 'u-bob', username: 'bob', display_name: 'Bob', profile_description: '', timezone: '', ...body,
    }));
    render(<ProfileSettings />);
    const box = await screen.findByLabelText('profile.about');
    fireEvent.change(box, { target: { value: 'x'.repeat(2001) } });
    fireEvent.blur(box);
    expect(screen.getByText('profile.tooLong(2000,2001)')).toBeTruthy();
    expect(api.patch).not.toHaveBeenCalled();
    fireEvent.change(box, { target: { value: 'Backend engineer.' } });
    fireEvent.blur(box);
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/me', { profile_description: 'Backend engineer.' }));

    fireEvent.click(screen.getByRole('button', { name: 'profile.timezone' }));
    fireEvent.click(await screen.findByText(/Asia\/Tokyo/));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/me', { timezone: 'Asia/Tokyo' }));
    expect(teamTimezone()).toBe('Asia/Tokyo');
  });

  it('名字失焦 / 回车就存，没改或清空不存；点头像选图就存，恢复默认头像直接存；Server 连不上给黄色提示', async () => {
    api.get.mockResolvedValue({ id: 'u-bob', username: 'bob', display_name: 'Bob', profile_description: '', timezone: '' });
    const profileUpdate = vi.fn().mockResolvedValue({ ok: true });
    const profileChooseAvatar = vi.fn().mockResolvedValue({ canceled: false, filePath: '/tmp/a.png', previewDataUrl: 'data:' });
    vi.stubGlobal('window', Object.assign(window, { electronAPI: { profileUpdate, profileChooseAvatar } }));
    render(<ProfileSettings />);
    const name = (await screen.findByLabelText('profile.identity')) as HTMLInputElement;
    expect(name.value).toBe('Bob');
    fireEvent.blur(name);
    fireEvent.change(name, { target: { value: '  ' } });
    fireEvent.blur(name);
    expect(profileUpdate).not.toHaveBeenCalled();
    expect(name.value).toBe('Bob');
    fireEvent.change(name, { target: { value: ' Bobby ' } });
    fireEvent.keyDown(name, { key: 'Enter' });
    fireEvent.blur(name);
    await waitFor(() => expect(profileUpdate).toHaveBeenCalledWith({ name: 'Bobby', avatar: { type: 'keep' } }));
    expect(profileUpdate).toHaveBeenCalledTimes(1);
    await screen.findByText('settings.saveState.saved');

    // 头像点开是弹层：上传走主进程选图，恢复默认在同一个弹层里
    fireEvent.click(screen.getByRole('button', { name: 'profile.changeAvatar' }));
    fireEvent.click(await screen.findByText('avatar.upload'));
    await waitFor(() => expect(profileUpdate).toHaveBeenLastCalledWith({ name: null, avatar: { type: 'set', filePath: '/tmp/a.png' } }));
    profileUpdate.mockResolvedValueOnce({ ok: true, synced: false });
    fireEvent.click(screen.getByRole('button', { name: 'profile.changeAvatar' }));
    fireEvent.click(await screen.findByText('avatar.reset'));
    await waitFor(() => expect(profileUpdate).toHaveBeenLastCalledWith({ name: null, avatar: { type: 'reset' } }));
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith('settings.userProfile.edit.savedLocally'));
    profileUpdate.mockRejectedValueOnce(new Error('x'));
    fireEvent.change(name, { target: { value: 'Z' } });
    fireEvent.blur(name);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('settings.userProfile.edit.saveFailed'));
  });
});

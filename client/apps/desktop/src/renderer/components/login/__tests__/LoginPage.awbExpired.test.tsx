// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
  }),
}));
vi.mock('@/components/title-bar/WindowControls', () => ({ WindowControls: () => null }));

import { LoginPage } from '../LoginPage.awb';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** 已存会话过期:输入的新密码必须真正走 api.login,而不是再拿旧会话重试。 */
describe('AWB login with an expired saved session', () => {
  it.each([
    ['testConnection reports auth_invalid', { ok: false, error: 'node ticket (auth_invalid)' }],
    ['testConnection throws 401', new Error('HTTP 401 unauthorized')],
  ])('%s: switches back to the submit form', async (_name, outcome) => {
    const awb = {
      get: vi.fn(async () => ({
        configured: true,
        controlPlaneUrl: 'http://cp.example:8788',
        operator: 'alice',
      })),
      testConnection: vi.fn(async () => {
        if (outcome instanceof Error) throw outcome;
        return outcome;
      }),
      login: vi.fn(async () => undefined),
    };
    vi.stubGlobal('electronAPI', { awb, authEnterLocal: vi.fn(async () => undefined) });

    render(<LoginPage />);

    const submit = await screen.findByTestId('login-awb-submit');
    expect(screen.queryByTestId('login-awb-resume')).toBeNull();
    expect(screen.getByText('登录已失效，请重新输入密码')).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText('密码'), { target: { value: 'new-pass' } });
    fireEvent.click(submit);

    await waitFor(() =>
      expect(awb.login).toHaveBeenCalledWith('alice', 'new-pass', 'http://cp.example:8788'),
    );
  });
});

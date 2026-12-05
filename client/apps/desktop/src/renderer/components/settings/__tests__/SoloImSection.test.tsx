// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { SoloImSection } from '../SoloImSection';
import type { SoloImConnection, SoloImSettings } from '../../../../shared/soloIm';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/hooks/useProjectPickerOptions', () => ({
  useProjectPickerOptions: () => [{ name: '产品文档', path: 'awb://docs' }],
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: async () => true }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('connects with a selected project and opens a locally available recent conversation', async () => {
  const connection: SoloImConnection = {
    id: 'tchi_test',
    channel_type: 'dingtalk',
    bot_name: '',
    bound: true,
    working_dir: 'awb://docs',
    engine: 'codex',
    this_device: true,
    device_online: true,
    recent_session_id: 'solo-im-session',
    connection: { state: 'connected', error: '' },
  };
  const platforms: SoloImSettings['platforms'] = [{
    type: 'dingtalk',
    callback_url: '',
    fields: [
      { key: 'app_key', secret: false, min_len: 1 },
      { key: 'app_secret', secret: true, min_len: 1 },
    ],
  }];
  let connected = false;
  const connect = vi.fn(async () => {
    connected = true;
    return connection;
  });
  vi.stubGlobal('electronAPI', {
    soloIm: { settings: async () => ({ platforms, connections: connected ? [connection] : [] }), connect },
  });
  render(
    <MemoryRouter initialEntries={['/settings']}>
      <Routes>
        <Route path="/settings" element={<SoloImSection />} />
        <Route path="/cc-agent/solo-im-session" element={<p>最近会话</p>} />
      </Routes>
    </MemoryRouter>,
  );
  const submit = await screen.findByRole('button', { name: 'connect' });
  expect(submit.hasAttribute('disabled')).toBe(true);
  fireEvent.change(screen.getByLabelText('field.app_key'), { target: { value: ' app ' } });
  fireEvent.change(screen.getByLabelText('field.app_secret'), { target: { value: ' secret ' } });
  fireEvent.change(screen.getByLabelText('solo.project'), { target: { value: 'awb://docs' } });
  fireEvent.change(screen.getByLabelText('solo.engine'), { target: { value: 'codex' } });
  fireEvent.click(submit);
  await waitFor(() => expect(connect).toHaveBeenCalledWith({
    channel_type: 'dingtalk', config: { app_key: 'app', app_secret: 'secret' },
    working_dir: 'awb://docs', engine: 'codex',
  }));
  fireEvent.click(await screen.findByRole('button', { name: 'solo.openConversation' }));
  expect(screen.getByText('最近会话')).toBeTruthy();
});

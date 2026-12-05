// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { SoloImSection } from '../SoloImSection';
import type { SoloImConnection, SoloImProjectPreference, SoloImSettings } from '../../../../shared/soloIm';

vi.mock('react-i18next', async (original) => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/hooks/useProjectPickerOptions', () => ({
  useProjectPickerOptions: () => [{ name: '产品文档', path: 'awb://docs' }],
}));
vi.mock('@/hooks/useAwbRemoteCatalog', () => ({
  useAwbRemoteCatalog: () => ({ providers: [], capabilities: { availableModels: [{ id: 'codex-model', displayName: 'Codex model' }] } }),
}));
vi.mock('@/components/new-chat/ModelSelector', () => ({
  ModelSelector: ({ ariaContext, agentSwitch }: {
    ariaContext: string; agentSwitch: { onSwitch(engine: string, modelId: string): void };
  }) => <button aria-label={ariaContext} onClick={() => agentSwitch.onSwitch('codex', 'codex-model')}>Model</button>,
}));
vi.mock('@/components/new-chat/PermissionSelector', () => ({
  PermissionSelector: ({ ariaContext, onPermissionModeChange }: {
    ariaContext: string; onPermissionModeChange(value: string): void;
  }) => <button aria-label={ariaContext} onClick={() => onPermissionModeChange('ask')}>Permission</button>,
}));
const { importFolder } = vi.hoisted(() => ({
  importFolder: vi.fn(async () => ({ ok: true })),
}));
vi.mock('@/lib/awbImportLocalProject', () => ({ importLocalProjectToAwb: importFolder }));
vi.mock('@/components/awb/AwbCreateProjectDialog', () => ({
  AwbCreateProjectDialog: ({ open, onOpenChange }: { open: boolean; onOpenChange(open: boolean): void }) =>
    open ? <button onClick={() => onOpenChange(false)}>Close blank project</button> : null,
}));
vi.mock('../AwbSshBrowseDialog', () => ({
  AwbSshBrowseDialog: ({ open, hosts }: { open: boolean; hosts: { id: string }[] }) =>
    open ? <p>SSH hosts: {hosts.map(({ id }) => id).join(', ')}</p> : null,
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: async () => true }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('configures project rows and connects from the credentials-only page', async () => {
  const connection: SoloImConnection = {
    id: 'tchi_test',
    channel_type: 'dingtalk',
    bot_name: '',
    bound: true,
    working_dir: 'awb://docs',
    engine: 'codex',
    model: 'codex-model',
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
  const saveProject = vi.fn(async (value: SoloImProjectPreference) => value);
  const configure = vi.fn(async () => connection);
  vi.stubGlobal('electronAPI', {
    soloIm: { settings: async () => ({ platforms, connections: connected ? [connection] : [], projects: [] }), connect, saveProject, configure },
  });
  render(
    <MemoryRouter initialEntries={['/settings']}>
      <Routes>
        <Route path="/settings" element={<SoloImSection />} />
        <Route path="/cc-agent/solo-im-session" element={<p>最近会话</p>} />
      </Routes>
    </MemoryRouter>,
  );
  expect(await screen.findByRole('button', { name: /platform.dingtalk/ })).toBeTruthy();
  expect(screen.queryByLabelText('Client ID')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'solo.routing' }));
  expect(screen.getByText('solo.dialogue')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'solo.model · 产品文档' }));
  await waitFor(() => expect(saveProject).toHaveBeenCalledWith({
    working_dir: 'awb://docs', engine: 'codex', model: 'codex-model', effort: null, permission_mode: 'bypassPermissions',
  }));
  fireEvent.click(screen.getByRole('button', { name: 'solo.permission · 产品文档' }));
  await waitFor(() => expect(saveProject).toHaveBeenLastCalledWith({
    working_dir: 'awb://docs', engine: 'codex', model: 'codex-model', effort: null, permission_mode: 'ask',
  }));
  fireEvent.click(screen.getByRole('button', { name: 'solo.back' }));
  fireEvent.click(screen.getByRole('button', { name: /platform.dingtalk/ }));
  const submit = screen.getByRole('button', { name: 'connect' });
  expect(submit.hasAttribute('disabled')).toBe(true);
  fireEvent.change(screen.getByLabelText('Client ID'), { target: { value: ' app ' } });
  fireEvent.change(screen.getByLabelText('Client Secret'), { target: { value: ' secret ' } });
  expect(screen.queryByLabelText('solo.project')).toBeNull();
  fireEvent.click(submit);
  await waitFor(() => expect(connect).toHaveBeenCalledWith({
    channel_type: 'dingtalk', config: { app_key: 'app', app_secret: 'secret' },
    working_dir: 'awb://default', engine: 'claude-code', model: null,
  }));
  fireEvent.click(await screen.findByRole('button', { name: 'solo.project' }));
  const picker = await screen.findByRole('dialog');
  expect(picker.querySelector('input')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'solo.dialogue' }));
  await waitFor(() => expect(configure).toHaveBeenCalledWith(connection.id, {
    working_dir: 'awb://default', engine: 'claude-code', model: null,
  }));
  fireEvent.click(await screen.findByRole('button', { name: 'solo.openConversation' }));
  expect(screen.getByText('最近会话')).toBeTruthy();
});

it('guides DingTalk users to the link in their private chat and copies a message for Weaver', async () => {
  const pairing = vi.fn(async () => ({ message: '/bind test-message', expires_at: '2026-12-05T03:00:00Z' }));
  const writeText = vi.fn(async () => {});
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  vi.stubGlobal('electronAPI', {
    soloIm: {
      pairing,
      settings: async () => ({
        platforms: ['dingtalk', 'weaver'].map(type => ({ type, fields: [], callback_url: '' })), projects: [],
        connections: ['dingtalk', 'weaver'].map(channel_type => ({
          id: `tchi_${channel_type}`, channel_type, bound: false, this_device: true, working_dir: 'awb://default',
          device_online: true, connection: { state: 'connected', error: '' },
        })),
      }),
    },
  });
  render(<MemoryRouter><SoloImSection /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: /platform.dingtalk/ }));
  expect(screen.getByText('solo.dingtalkBindHint')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'solo.copyBinding' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'solo.back' }));
  fireEvent.click(await screen.findByRole('button', { name: /platform.weaver/ }));
  expect(pairing).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'solo.copyBinding' }));
  await screen.findByText('solo.bindingCopied');
  expect(pairing).toHaveBeenCalledWith('tchi_weaver');
  expect(writeText).toHaveBeenCalledWith('/bind test-message');
});

it('offers all three Solo project actions from Project and Model settings', async () => {
  const rpc = vi.fn(async () => ({ hosts: [{ id: 'ssh-host' }] }));
  vi.stubGlobal('electronAPI', {
    awb: { rpc },
    soloIm: { settings: async () => ({
      platforms: [{ type: 'weaver', fields: [], callback_url: '' }],
      projects: [], connections: [],
    }) },
  });
  render(<MemoryRouter><SoloImSection /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'solo.routing' }));
  const openMenu = async () => {
    fireEvent.keyDown(screen.getByRole('button', { name: 'solo.addProject' }), { key: 'ArrowDown' });
    return await screen.findAllByRole('menuitem');
  };

  const menu = await openMenu();
  expect(menu.map(item => item.textContent)).toEqual([
    'ccAgent.sidebar.blankProject.title',
    'ccAgent.sidebar.addProjectLocal',
    'ccAgent.sidebar.addProjectRemote',
  ]);
  fireEvent.click(menu[0]);
  fireEvent.click(await screen.findByRole('button', { name: 'Close blank project' }));

  fireEvent.click((await openMenu())[1]);
  expect(importFolder).toHaveBeenCalledOnce();

  fireEvent.click((await openMenu())[2]);
  expect(await screen.findByText('SSH hosts: ssh-host')).toBeTruthy();
  expect(rpc).toHaveBeenCalledWith('ssh_host_list', {});
});

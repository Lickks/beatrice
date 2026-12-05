// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

import { useSessionMoveMenu } from '../useSessionMoveMenu';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/settings/AwbSshBrowseDialog', () => ({
  AwbSshBrowseDialog: ({ hosts, onProjectAdded }: {
    hosts: { id: string }[];
    onProjectAdded(host: string, dir: string): void;
  }) => <button onClick={() => onProjectAdded(hosts[0]!.id, '/srv/new')}>Add SSH project</button>,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function MoveMenu({ onMove, running = false }: { onMove(dir: string): void; running?: boolean }) {
  const actions = useSessionMoveMenu(onMove, { sessionId: 'task', running });
  return <><button onClick={actions.onAddRemoteProject}>Remote connection</button>{actions.dialog}</>;
}

it('moves the current task after the remote directory is registered', async () => {
  const onMove = vi.fn();
  const rpc = vi.fn(async () => ({ hosts: [{ id: 'remote-host' }] }));
  vi.stubGlobal('electronAPI', { awb: { rpc } });

  render(<MemoryRouter><MoveMenu onMove={onMove} /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'Remote connection' }));
  const add = await screen.findByRole('button', { name: 'Add SSH project' });
  expect(rpc).toHaveBeenCalledWith('ssh_host_list', {});
  expect(onMove).not.toHaveBeenCalled();

  fireEvent.click(add);
  expect(onMove).toHaveBeenCalledWith('ssh://remote-host/srv/new');
});

it('keeps the running-task restriction when preparing a remote target', () => {
  const onMove = vi.fn();
  const rpc = vi.fn();
  vi.stubGlobal('electronAPI', { awb: { rpc } });

  render(<MemoryRouter><MoveMenu onMove={onMove} running /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'Remote connection' }));
  expect(rpc).not.toHaveBeenCalled();
  expect(onMove).not.toHaveBeenCalled();
});

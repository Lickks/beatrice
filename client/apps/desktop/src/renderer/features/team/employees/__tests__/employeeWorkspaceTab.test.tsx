// @vitest-environment jsdom
/** 「工位」页签（ADR-0028）：清单、SSH 项目两边切换、从运行记录定位。文件树 / 终端本身是 Solo 的组件，这里只看传给它们什么。 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, o?: { title?: string }) => (o?.title ? `${k}:${o.title}` : k), i18n: { language: 'zh-CN' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../../right-sidebar/plugins/file-browser/FileBrowserBody', () => ({
  FileBrowserBody: ({ ctx, state }: { ctx: { workdir: string; remoteHostId: string }; state: { revealDirPath?: string } }) => (
    <div data-testid="browser" data-workdir={ctx.workdir} data-host={ctx.remoteHostId} data-reveal={state.revealDirPath ?? ''} />
  ),
}));
vi.mock('../../../workspace-terminal/TerminalTabBody', () => ({
  TerminalTabBody: ({ ctx }: { ctx: { workdir: string; remoteHostId: string } }) => (
    <div data-testid="terminal" data-workdir={ctx.workdir} data-host={ctx.remoteHostId} />
  ),
}));
const dispose = vi.fn();
vi.mock('../../../workspace-terminal/disposeTerminal', () => ({ disposeTerminalResources: (id: string) => dispose(id) }));

import { EmployeeWorkspaceTab } from '../EmployeeWorkspaceTab';
import type { TeamEmployee } from '../types';

const open = vi.fn();
const employee = { id: 'emp1' } as TeamEmployee;
const HOST = 'awb-employee:emp1';

beforeEach(() => {
  open.mockResolvedValue({
    remoteHostId: HOST,
    focus: null,
    workspaces: [
      { name: 'team-acme-1', kind: 'issue', title: '修登录', identifier: 'ACME-1', running: true, last_run_at: 'x', ssh: null },
      { name: 'tp-a-b', kind: 'project', title: '板卡验证', identifier: null, running: false, last_run_at: 'y', ssh: { host: 'lab-02', dir: '/srv/board' } },
    ],
  });
  (window as unknown as { electronAPI: unknown }).electronAPI = { team: { openEmployeeWorkspace: open } };
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('EmployeeWorkspaceTab', () => {
  it('lists readable workspaces and browses them as the employee', async () => {
    render(<EmployeeWorkspaceTab employee={employee} runId={null} />);
    expect(await screen.findByText('ACME-1 修登录')).toBeTruthy();
    expect(screen.getByText('workspace.running')).toBeTruthy();
    expect(screen.getByText('workspace.runningWarning')).toBeTruthy();
    const browser = screen.getByTestId('browser');
    expect(browser.dataset.workdir).toBe('awb://team-acme-1');
    expect(browser.dataset.host).toBe(HOST);
    expect(open).toHaveBeenCalledWith('emp1', null);
  });

  it('opens an SSH project on the remote machine, with the server scratch directory one click away', async () => {
    render(<EmployeeWorkspaceTab employee={employee} runId={null} />);
    fireEvent.click(await screen.findByText('板卡验证'));
    expect(screen.getByText('lab-02:/srv/board')).toBeTruthy();
    expect(screen.getByTestId('browser').dataset.workdir).toBe('ssh://lab-02/srv/board');
    fireEvent.click(screen.getByText('workspace.openTerminal'));
    expect(screen.getByTestId('terminal').dataset.workdir).toBe('ssh://lab-02/srv/board');
    expect(screen.getByTestId('terminal').dataset.host).toBe(HOST);
    fireEvent.click(screen.getByText('workspace.scratch'));
    expect(screen.getByTestId('browser').dataset.workdir).toBe('awb://tp-a-b');
    // 换目录时上一条远端 shell 一起关掉
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('lands on the directory of the run it was opened from', async () => {
    const base = await open();
    open.mockClear();
    open.mockResolvedValueOnce({ ...base, workspaces: [...base.workspaces].reverse(), focus: { workspace: 'team-acme-1', path: 'src' } });
    render(<EmployeeWorkspaceTab employee={employee} runId="trun_1" />);
    await waitFor(() => expect(screen.getByTestId('browser').dataset.reveal).toBe('src'));
    expect(screen.getByTestId('browser').dataset.workdir).toBe('awb://team-acme-1');
    expect(open).toHaveBeenCalledWith('emp1', 'trun_1');
  });
});

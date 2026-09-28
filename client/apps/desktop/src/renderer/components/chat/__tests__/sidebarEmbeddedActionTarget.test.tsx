// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <>{children}</> : null,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuItem: ({ children, onClick }: { children: ReactNode; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
  DropdownMenuSub: ({ children, onOpenChange }: { children: ReactNode; onOpenChange?: (open: boolean) => void }) => (
    <div>
      <button type="button" onClick={() => onOpenChange?.(true)}>
        expand-submenu
      </button>
      {children}
    </div>
  ),
  DropdownMenuSubTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuSubContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock('@/features/right-sidebar/lib/openInSidebarBrowser', () => ({
  openUrlInSidebarBrowser: vi.fn(async () => undefined),
  pathToFileUrl: (path: string) => `file://${path}`,
}));

vi.mock('@/features/right-sidebar/lib/openInSidebarFileBrowser', () => ({
  openDirInSidebarFileBrowser: vi.fn(async () => undefined),
  openExternalFileInSidebarFileBrowser: vi.fn(async () => undefined),
  openFileInSidebarFileBrowser: vi.fn(async () => undefined),
}));

vi.mock('@/lib/remoteFileOpen', () => ({
  copyRemoteChatFile: vi.fn(),
  fetchChatFileWithToasts: vi.fn(),
  revealRemoteChatFile: vi.fn(),
}));

vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

import { SessionNavigationModeProvider } from '@/features/cc-agent/embeddedSessionNavigation';
import { openUrlInSidebarBrowser } from '@/features/right-sidebar/lib/openInSidebarBrowser';
import {
  openExternalFileInSidebarFileBrowser,
  openFileInSidebarFileBrowser,
} from '@/features/right-sidebar/lib/openInSidebarFileBrowser';
import { fetchChatFileWithToasts } from '@/lib/remoteFileOpen';
import { LOCAL_FILE_ORIGIN } from '@/lib/sessionFileOrigin';
import { ChatSessionFileProvider } from '../ChatSessionFileContext';
import { useFileChipContextMenu } from '../useFileChipContextMenu';
import { useOpenWithMenu } from '../useOpenWithMenu';

function ActionProbe() {
  const menu = useFileChipContextMenu({
    getAbsPath: () => '/repo/src/App.tsx',
    sidebarOpenSessionId: 'worker-a',
  });
  return (
    <>
      <button type="button" onClick={() => menu.openAt(10, 20)}>
        open-menu
      </button>
      {menu.menu}
    </>
  );
}

function ExternalFileActionProbe() {
  const menu = useFileChipContextMenu({
    getAbsPath: () => 'C:\\tmp\\outside.md',
  });
  return (
    <>
      <button type="button" onClick={() => menu.openAt(10, 20)}>
        open-external-menu
      </button>
      {menu.menu}
    </>
  );
}

function LinkActionProbe() {
  const menu = useOpenWithMenu({ sessionId: 'worker-a' });
  return (
    <>
      <button type="button" onClick={() => menu.openAt(10, 20, 'https://example.com/')}>
        open-link-menu
      </button>
      {menu.menu}
    </>
  );
}

function RemoteOpenWithProbe() {
  const menu = useFileChipContextMenu({ getAbsPath: () => '/remote/a.txt' });
  useEffect(() => menu.openAt(10, 20), []);
  return (
    <>
      <button type="button" onClick={() => menu.openAt(10, 20)}>
        reopen-remote-menu
      </button>
      {menu.menu}
    </>
  );
}

function remoteWrapper(children: ReactNode) {
  return (
    <ChatSessionFileProvider
      value={{ sessionId: 'awb-session', workingDir: 'awb://default', origin: { kind: 'awb' } }}
    >
      {children}
    </ChatSessionFileProvider>
  );
}

function wrapper(children: ReactNode) {
  return (
    <SessionNavigationModeProvider
      mode="sidebar-embedded"
      sidebarTargetSessionId="lead-a"
    >
      <ChatSessionFileProvider
        value={{
          sessionId: 'worker-a',
          workingDir: '/repo',
          origin: LOCAL_FILE_ORIGIN,
        }}
      >
        {children}
      </ChatSessionFileProvider>
    </SessionNavigationModeProvider>
  );
}

describe('sidebar-embedded action target', () => {
  beforeEach(() => vi.clearAllMocks());

  it('opens file-browser and web-browser tabs in the visible Lead bucket', async () => {
    render(wrapper(<ActionProbe />));

    fireEvent.click(screen.getByText('open-menu'));
    fireEvent.click(screen.getByText('chat.markdownRenderer.openInSidebarFileBrowser'));
    await waitFor(() =>
      expect(openFileInSidebarFileBrowser).toHaveBeenCalledWith('lead-a', 'src/App.tsx'),
    );

    fireEvent.click(screen.getByText('open-menu'));
    fireEvent.click(screen.getByText('chat.markdownRenderer.openInSidebarBrowser'));
    await waitFor(() =>
      expect(openUrlInSidebarBrowser).toHaveBeenCalledWith(
        'lead-a',
        'file:///repo/src/App.tsx',
      ),
    );
  });

  it('routes link menus to the same visible Lead browser bucket', async () => {
    render(wrapper(<LinkActionProbe />));

    fireEvent.click(screen.getByText('open-link-menu'));
    fireEvent.click(screen.getByText('chat.markdownRenderer.openInSidebarBrowser'));

    await waitFor(() =>
      expect(openUrlInSidebarBrowser).toHaveBeenCalledWith('lead-a', 'https://example.com/'),
    );
  });

  it('materializes a remote file once and reuses cachePath for list/default/specific app', async () => {
    vi.mocked(fetchChatFileWithToasts).mockResolvedValue('C:\\cache\\a.txt');
    Object.assign(window, {
      electronAPI: {
        listOpenWithApps: vi.fn().mockResolvedValue({
          success: true,
          apps: [{ id: 'notepad', label: 'Notepad' }],
        }),
        openPath: vi.fn().mockResolvedValue({ success: true }),
        openFileWithApp: vi.fn().mockResolvedValue({ success: true }),
      },
    });
    render(remoteWrapper(<RemoteOpenWithProbe />));

    fireEvent.click(screen.getByText('expand-submenu'));
    fireEvent.click(await screen.findByText('Notepad'));
    await waitFor(() =>
      expect(window.electronAPI.openFileWithApp).toHaveBeenCalledWith({
        filePath: 'C:\\cache\\a.txt',
        appId: 'notepad',
      }),
    );
    expect(window.electronAPI.listOpenWithApps).toHaveBeenCalledWith({ filePath: 'C:\\cache\\a.txt' });
    expect(fetchChatFileWithToasts).toHaveBeenCalledTimes(1);
  });

  it('uses the materialized cachePath for the remote default app action', async () => {
    vi.mocked(fetchChatFileWithToasts).mockResolvedValue('C:\\cache\\a.txt');
    Object.assign(window, {
      electronAPI: {
        listOpenWithApps: vi.fn().mockResolvedValue({ success: true, apps: [] }),
        openPath: vi.fn().mockResolvedValue({ success: true }),
        openFileWithApp: vi.fn().mockResolvedValue({ success: true }),
      },
    });
    render(remoteWrapper(<RemoteOpenWithProbe />));

    fireEvent.click(screen.getByText('chat.media.openWithApp'));
    await waitFor(() =>
      expect(window.electronAPI.openPath).toHaveBeenCalledWith('C:\\cache\\a.txt'),
    );
    expect(fetchChatFileWithToasts).toHaveBeenCalledTimes(1);
  });

  it('retries remote materialization after a null result', async () => {
    vi.mocked(fetchChatFileWithToasts)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce('C:\\cache\\retry.txt');
    Object.assign(window, {
      electronAPI: {
        listOpenWithApps: vi.fn().mockResolvedValue({ success: true, apps: [] }),
        openPath: vi.fn().mockResolvedValue({ success: true }),
        openFileWithApp: vi.fn().mockResolvedValue({ success: true }),
      },
    });
    render(remoteWrapper(<RemoteOpenWithProbe />));

    fireEvent.click(screen.getByText('chat.media.openWithApp'));
    await waitFor(() => expect(fetchChatFileWithToasts).toHaveBeenCalledTimes(1));
    expect(window.electronAPI.openPath).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('reopen-remote-menu'));
    fireEvent.click(screen.getByText('chat.media.openWithApp'));
    await waitFor(() =>
      expect(window.electronAPI.openPath).toHaveBeenCalledWith('C:\\cache\\retry.txt'),
    );
    expect(fetchChatFileWithToasts).toHaveBeenCalledTimes(2);
  });

  it('retries remote materialization after a rejected request', async () => {
    vi.mocked(fetchChatFileWithToasts)
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockResolvedValueOnce('C:\\cache\\retry.txt');
    Object.assign(window, {
      electronAPI: {
        listOpenWithApps: vi.fn().mockResolvedValue({ success: true, apps: [] }),
        openPath: vi.fn().mockResolvedValue({ success: true }),
        openFileWithApp: vi.fn().mockResolvedValue({ success: true }),
      },
    });
    render(remoteWrapper(<RemoteOpenWithProbe />));

    fireEvent.click(screen.getByText('chat.media.openWithApp'));
    await waitFor(() => expect(fetchChatFileWithToasts).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByText('reopen-remote-menu'));
    fireEvent.click(screen.getByText('chat.media.openWithApp'));
    await waitFor(() =>
      expect(window.electronAPI.openPath).toHaveBeenCalledWith('C:\\cache\\retry.txt'),
    );
    expect(fetchChatFileWithToasts).toHaveBeenCalledTimes(2);
  });

  it('opens a local file outside the workdir through the external-file preview path', async () => {
    render(wrapper(<ExternalFileActionProbe />));

    fireEvent.click(screen.getByText('open-external-menu'));
    fireEvent.click(screen.getByText('chat.markdownRenderer.openInSidebarFileBrowser'));

    await waitFor(() =>
      expect(openExternalFileInSidebarFileBrowser).toHaveBeenCalledWith(
        'lead-a',
        'C:\\tmp\\outside.md',
      ),
    );
    expect(openFileInSidebarFileBrowser).not.toHaveBeenCalled();
  });

  it('opens a remote file outside the workdir as a read-only preview of its local copy', async () => {
    vi.mocked(fetchChatFileWithToasts).mockResolvedValue('C:\\cache\\a.txt');
    render(remoteWrapper(<RemoteOpenWithProbe />));

    fireEvent.click(screen.getByText('chat.markdownRenderer.openInSidebarFileBrowser'));

    await waitFor(() =>
      expect(openExternalFileInSidebarFileBrowser).toHaveBeenCalledWith(
        'awb-session',
        'C:\\cache\\a.txt',
      ),
    );
    expect(fetchChatFileWithToasts).toHaveBeenCalledWith({ kind: 'awb' }, 'awb://default', '/remote/a.txt');
    expect(openFileInSidebarFileBrowser).not.toHaveBeenCalled();
  });
});

import { describe, expect, it, vi } from 'vitest';

const { handlers, showTeamInboxToast, win } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  showTeamInboxToast: vi.fn((..._args: unknown[]) => true),
  win: { isDestroyed: () => false },
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (ch: string, fn: (...args: unknown[]) => unknown) => handlers.set(ch, fn) },
  shell: {},
  BrowserWindow: { fromWebContents: () => win },
}));
vi.mock('../../notificationService.js', () => ({ showTeamInboxToast }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../../secondary-windows.js', () => ({ openTeamIssueInNewWindow: vi.fn() }));
vi.mock('../teamEvents.js', () => ({ teamEventStream: { start: vi.fn() } }));
vi.mock('../../awb/folderZip.js', () => ({}));
vi.mock('../../awb/importLocalFolder.js', () => ({ describeTooLarge: () => '' }));
vi.mock('../teamHttp.js', () => ({ TEAM_METHODS: [], TeamHttpError: Error }));

import { parseTeamNotify, registerTeamIpc } from '../ipc';

const base = {
  itemId: 'tinb_1',
  spaceName: '演示空间',
  spaceAvatar: '',
  title: 'T',
  body: 'b',
  kind: 'needs-reply',
  route: '/team/s1/inbox?issue=i1',
};

describe('team:notify', () => {
  it('only accepts team routes, known kinds and trims the text', () => {
    expect(parseTeamNotify(base)).toEqual(base);
    expect(parseTeamNotify({ ...base, route: '/team/s1/issues/i1' })?.route).toBe('/team/s1/issues/i1');
    expect(parseTeamNotify({ ...base, route: '/team/s1/inbox?next=https://evil.example' })).toBeNull();
    expect(parseTeamNotify({ ...base, route: 'https://evil.example' })).toBeNull();
    expect(parseTeamNotify({ ...base, route: '/settings' })).toBeNull();
    expect(parseTeamNotify({ ...base, title: ' ' })).toBeNull();
    expect(parseTeamNotify({ ...base, spaceName: '' })).toBeNull();
    expect(parseTeamNotify({ ...base, itemId: '../x' })).toBeNull();
    expect(parseTeamNotify({ ...base, kind: 'pwned' })).toBeNull();
    expect(parseTeamNotify({ ...base, spaceAvatar: undefined })).toBeNull();
    expect(parseTeamNotify({ ...base, title: 'x'.repeat(300) })?.title.length).toBe(200);
  });

  it('hands the item to the corner character and routes the sender window on click', () => {
    registerTeamIpc();
    const send = vi.fn();
    const sender = { send, isDestroyed: () => false };
    const notify = handlers.get('team:notify')!;
    expect(notify({ sender }, { ...base, route: 'javascript:alert(1)' })).toBe(false);
    expect(showTeamInboxToast).not.toHaveBeenCalled();

    expect(notify({ sender }, base)).toBe(true);
    const [getWindow, payload, onActivate] = showTeamInboxToast.mock.calls[0] as [() => unknown, unknown, () => void];
    expect(getWindow()).toBe(win);
    expect(payload).toEqual(base);
    onActivate();
    expect(send).toHaveBeenCalledWith('team:navigate', '/team/s1/inbox?issue=i1');
  });
});

import { describe, expect, it, vi } from 'vitest';

const { handlers, shown, win } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  shown: [] as { opts: { title: string; body: string }; click?: () => void }[],
  win: { isDestroyed: () => false, isVisible: () => false, isMinimized: () => true, show: vi.fn(), restore: vi.fn(), focus: vi.fn() },
}));

vi.mock('electron', () => {
  class Notification {
    static isSupported = () => true;
    entry: (typeof shown)[number];
    constructor(opts: { title: string; body: string }) {
      this.entry = { opts };
    }
    on(name: string, cb: () => void) {
      if (name === 'click') this.entry.click = cb;
    }
    show() {
      shown.push(this.entry);
    }
  }
  return {
    ipcMain: { handle: (ch: string, fn: (...args: unknown[]) => unknown) => handlers.set(ch, fn) },
    shell: {},
    Notification,
    BrowserWindow: { fromWebContents: () => win },
  };
});
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../../secondary-windows.js', () => ({ openTeamIssueInNewWindow: vi.fn() }));
vi.mock('../teamEvents.js', () => ({ teamEventStream: { start: vi.fn() } }));
vi.mock('../../awb/folderZip.js', () => ({}));
vi.mock('../../awb/importLocalFolder.js', () => ({ describeTooLarge: () => '' }));
vi.mock('../teamHttp.js', () => ({ TEAM_METHODS: [], TeamHttpError: Error }));

import { parseTeamNotify, registerTeamIpc } from '../ipc';

describe('team:notify', () => {
  it('only accepts team routes and trims the text', () => {
    expect(parseTeamNotify({ title: 'T', body: 'b', route: '/team/s1/issues/i1' })).toEqual({ title: 'T', body: 'b', route: '/team/s1/issues/i1' });
    expect(parseTeamNotify({ title: 'T', body: 'b', route: '/team/s1/inbox?issue=i1' })?.route).toBe('/team/s1/inbox?issue=i1');
    expect(parseTeamNotify({ title: 'T', body: 'b', route: '/team/s1/inbox?next=https://evil.example' })).toBeNull();
    expect(parseTeamNotify({ title: 'T', body: 'b', route: 'https://evil.example' })).toBeNull();
    expect(parseTeamNotify({ title: 'T', route: '/settings' })).toBeNull();
    expect(parseTeamNotify({ title: ' ', route: '/team/s1/issues/i1' })).toBeNull();
    expect(parseTeamNotify({ title: 'x'.repeat(300), route: '/team/s1/inbox' })?.title.length).toBe(200);
  });

  it('shows a system banner and routes the sender window on click', () => {
    registerTeamIpc();
    const send = vi.fn();
    const notify = handlers.get('team:notify')!;
    expect(notify({ sender: { send } }, { title: 'Hi', body: 'there', route: 'javascript:alert(1)' })).toBe(false);
    expect(notify({ sender: { send } }, { title: 'Hi', body: 'there', route: '/team/s1/issues/i1' })).toBe(true);
    expect(shown.at(-1)?.opts).toEqual({ title: 'Hi', body: 'there' });
    shown.at(-1)?.click?.();
    expect(win.restore).toHaveBeenCalled();
    expect(win.focus).toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith('team:navigate', '/team/s1/issues/i1');
  });
});

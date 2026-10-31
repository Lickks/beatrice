import { describe, expect, it, vi } from 'vitest';
const { handlers, request, soloWrite, makerConstructor, sessionConstructor } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(), request: vi.fn(),
  soloWrite: vi.fn(() => { throw new Error('Solo persistence must not run'); }),
  makerConstructor: vi.fn(() => { throw new Error('Solo Maker must not be constructed'); }),
  sessionConstructor: vi.fn(() => { throw new Error('Solo Session must not be constructed'); }),
}));
vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn) },
  BrowserWindow: {}, dialog: {}, Notification: class {}, shell: {} }));
vi.mock('../../messagePersistBroadcaster.js', () => new Proxy({}, { get: () => soloWrite }));
vi.mock('../../localDb/ipc/messages.js', () => new Proxy({}, { get: () => soloWrite }));
vi.mock('../../localDb/index.js', () => new Proxy({}, { get: () => soloWrite }));
vi.mock('../../../../../../packages/maker-core/src/maker.js', () => ({ Maker: makerConstructor }));
vi.mock('../../../../../../packages/maker-core/src/session.js', () => ({ Session: sessionConstructor }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../teamEvents.js', () => ({ teamEventStream: { start: vi.fn() } }));
vi.mock('../employeeWorkspace.js', () => ({}));
vi.mock('../../secondary-windows.js', () => ({}));
vi.mock('../../awb/folderZip.js', () => ({}));
vi.mock('../../awb/importLocalFolder.js', () => ({}));
vi.mock('../../mcp-apps/sandboxProtocol.js', () => ({}));
vi.mock('../../awb/store.js', () => ({
  onAwbSessionCredentialsChanged: vi.fn(() => () => {}),
  readAwbSessionCredentials: () => ({ operator: 'fake-operator', user: 'fake-user', nodeId: 'fake-node' }),
  resolveAwbControlPlaneUrl: () => 'https://cp.example',
}));
vi.mock('../teamHttp.js', () => ({ TEAM_METHODS: ['GET', 'POST'], TeamHttpError: class extends Error {},
  assertTeamPath: (value: string) => value, teamRequest: request,
}));

import { Maker, Session } from '@cindy/maker-core';
import { registerTeamIpc } from '../ipc';
import { teamConversationReplay } from '../teamConversationRuntime';

registerTeamIpc();

describe('production Team replay IPC → runtime → actual adapter', () => {
  it('转换CP完整事件回到Team响应，Solo实例和写库调用为0', async () => {
    const events = [
      { type: 'team_run_started', fresh_execution: true },
      { type: 'assistant', uuid: 'assistant-uuid', session_id: 'sdk-session', message: {
        role: 'assistant', id: 'message', model: 'claude', content: [{ type: 'text', text: 'native reply' }],
      } },
      { type: 'team_run_finished', status: 'completed' },
    ].map((event, index) => ({ chat_id: 'chat', run_id: 'run', generation: 'g1', engine: 'claude',
      seq: index + 1, run_seq: index + 1, direction: 'inbound', event, created_at: '2026-10-30T12:00:00Z' }));
    request.mockResolvedValueOnce({ events, next_cursor: 3, high_watermark: 3, generation: 'g1', revision: 1 });
    const result = await handlers.get('team:replayConversation')!({ sender: {} }, { chatId: 'chat', reset: true }) as {
      events: Array<{ event: { type: string; data: { text?: string } } }>; reset: boolean;
    };
    expect(request).toHaveBeenCalledWith('GET', '/team/v1/chats/chat/events?after_seq=0&limit=200');
    expect(result.events.find(row => row.event.type === 'text')?.event.data.text).toBe('native reply');
    expect(result.reset).toBe(true);
    expect(Maker).toBe(makerConstructor);
    expect(Session).toBe(sessionConstructor);
    expect(soloWrite).not.toHaveBeenCalled();
    expect(makerConstructor).not.toHaveBeenCalled();
    expect(sessionConstructor).not.toHaveBeenCalled();
    teamConversationReplay.dispose();
  });

  it('通用Team request不能读取聊天文件票或返回token/node URL', async () => {
    const count = request.mock.calls.length;
    for (const target of ['/team/v1/chats/chat/file-access', '/team/v1/chats/chat/file-access/?path=image.png',
      '/team/v1/chats/chat/%66ile-access', '/team/v1/chats/chat/file-access#ignored']) {
      await expect(handlers.get('team:request')!({ sender: {} }, 'POST', target, { path: 'image.png' }))
        .rejects.toThrow('[INVALID_PARAMS] Use Team conversation image reader');
    }
    expect(request.mock.calls.length).toBe(count);
  });

  it('通用Team request不能绕过replay直接取SDK raw', async () => {
    const count = request.mock.calls.length;
    await expect(handlers.get('team:request')!({ sender: {} }, 'GET', '/team/v1/chats/chat/events?after_seq=0')).rejects.toThrow('Use Team conversation replay');
    expect(request.mock.calls.length).toBe(count);
  });
});

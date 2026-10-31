import { describe, expect, it, vi } from 'vitest';

const { handlers, replay, trusted, readFile } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(), replay: vi.fn(), trusted: vi.fn(), readFile: vi.fn(),
}));
vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn) },
  BrowserWindow: {}, dialog: {}, Notification: class {}, shell: {} }));
vi.mock('../teamConversationRuntime.js', () => ({ teamConversationReplay: { replay } }));
vi.mock('../teamConversationFiles.js', async (original) => ({
  ...await original<typeof import('../teamConversationFiles')>(), readTeamConversationFile: readFile,
}));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: trusted }));
vi.mock('../teamEvents.js', () => ({ teamEventStream: { start: vi.fn() } }));
vi.mock('../employeeWorkspace.js', () => ({}));
vi.mock('../../secondary-windows.js', () => ({}));
vi.mock('../../awb/folderZip.js', () => ({}));
vi.mock('../../awb/importLocalFolder.js', () => ({}));
vi.mock('../../mcp-apps/sandboxProtocol.js', () => ({}));
vi.mock('../teamHttp.js', () => ({ TEAM_METHODS: [], TeamHttpError: Error }));

import { registerTeamIpc } from '../ipc';

registerTeamIpc();
const handle = handlers.get('team:replayConversation')!;

describe('Team replay IPC', () => {
  it('校验真实sender后才访问聊天回放', async () => {
    const sender = { sender: {} };
    const input = { chatId: 'chat', afterSeq: 1 };
    const result = { events: [], anchors: [], visibleRunIds: [], next_cursor: 1, high_watermark: 1, generation: 'generation', revision: 1 };
    replay.mockResolvedValueOnce(result);
    expect(await handle(sender, input)).toBe(result);
    expect(trusted).toHaveBeenCalledWith(sender);
    expect(replay).toHaveBeenCalledWith(input);
  });

  it('不允许未授权frame或附加SDK输入', async () => {
    const before = replay.mock.calls.length;
    trusted.mockImplementationOnce(() => { throw new Error('untrusted frame'); });
    await expect(handle({}, { chatId: 'chat' })).rejects.toThrow('untrusted frame');
    await expect(handle({}, { chatId: 'chat', event: { token: 'private' } })).rejects.toThrow('[INVALID_PARAMS]');
    expect(replay.mock.calls.length).toBe(before);
  });

  it('文件IPC用chat受控media映射替换原工位路径再取票', async () => {
    replay.mockResolvedValueOnce({ media: [{ runId: 'run', seq: 1, sourcePath: '/workspace/image.png',
      path: '/employee/tmp/chats/chat/image.png', mime: 'image/png' }] });
    readFile.mockResolvedValueOnce({ dataUrl: 'data:image/png;base64,AA==', mimeType: 'image/png', byteLength: 1 });
    await handlers.get('team:readConversationFile')!({ sender: {} }, { chatId: 'chat', path: '/workspace/image.png' });
    expect(readFile).toHaveBeenCalledWith({ chatId: 'chat', path: '/employee/tmp/chats/chat/image.png' });
  });

  it('CP和adapter错误返回固定IPC错误，不透出凭证/原始内容', async () => {
    replay.mockRejectedValueOnce(new Error('secret-token sdk-content C:/internal'));
    const promise = handle({}, { chatId: 'chat' });
    await expect(promise).rejects.toThrow('[INTERNAL] Unable to replay Team conversation');
    await expect(promise).rejects.not.toThrow('secret-token');
  });
});

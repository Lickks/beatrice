import { describe, expect, it, vi } from 'vitest';
vi.mock('../teamHttp.js', () => ({}));
const credentials = vi.hoisted(() => ({ current: { operator: 'operator', user: 'user', nodeId: 'node', nodeAccessToken: 'old-token' } }));
vi.mock('../../awb/store.js', () => ({ readAwbSessionCredentials: () => credentials.current,
  resolveAwbControlPlaneUrl: () => 'https://cp.example' }));
import { conversationFileScope, parseTeamConversationFileInput, readTeamConversationFile, TEAM_CONVERSATION_FILE_MAX_BYTES } from '../teamConversationFiles';

const root = '/srv/employee/tmp/chats/chat';
function harness() {
  const ticket = { node: { url: 'https://node.example' }, token: 'fake-chat-ticket', root, path: `${root}/image.png` };
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
  const teamRequest = vi.fn(async () => ticket);
  const requestRaw = vi.fn(async () => ({ status: 200, headers: {}, body: png }));
  const getScope = vi.fn(() => 'https://cp.example|fake-account');
  const deps = { teamRequest: teamRequest as unknown as typeof import('../teamHttp').teamRequest, requestRaw, getScope };
  return { ticket, png, teamRequest, requestRaw, getScope, deps };
}

describe('Team conversation file boundary', () => {
  it('main持票读固定下载路径并返回真实图片data URL', async () => {
    const h = harness();
    const result = await readTeamConversationFile({ chatId: 'chat', path: 'image.png' }, h.deps);
    expect(h.teamRequest).toHaveBeenCalledWith('POST', '/team/v1/chats/chat/file-access', { path: 'image.png' });
    const [url, options] = h.requestRaw.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(new URL(url).pathname).toBe('/fs/download');
    expect(new URL(url).searchParams.get('path')).toBe(`${root}/image.png`);
    expect(options).toMatchObject({ headers: { Authorization: 'Bearer fake-chat-ticket' }, maxResponseBytes: TEAM_CONVERSATION_FILE_MAX_BYTES });
    expect(result).toEqual({ dataUrl: `data:image/png;base64,${h.png.toString('base64')}`, mimeType: 'image/png', byteLength: h.png.length });
    expect(JSON.stringify(result)).not.toContain('fake-chat-ticket');
  });

  it('拒绝路径越界、票替换目标和非HTTP节点地址', async () => {
    for (const bad of [
      { path: '/srv/other/image.png' }, { path: `${root}/../secrets` },
      { node: { url: 'file:///C:/private' } }, { path: `${root}/different.png` },
    ]) {
      const h = harness(); Object.assign(h.ticket, bad);
      await expect(readTeamConversationFile({ chatId: 'chat', path: 'image.png' }, h.deps)).rejects.toThrow();
      expect(h.requestRaw).not.toHaveBeenCalled();
    }
  });

  it('拒绝伪图片、跳转、超限字节和账号切换', async () => {
    const html = harness(); html.requestRaw.mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.from('<svg onload="attack()"/>') });
    await expect(readTeamConversationFile({ chatId: 'chat', path: 'image.png' }, html.deps)).rejects.toThrow('Unsupported');
    const redirect = harness(); redirect.requestRaw.mockResolvedValueOnce({ status: 302, headers: {}, body: redirect.png });
    await expect(readTeamConversationFile({ chatId: 'chat', path: 'image.png' }, redirect.deps)).rejects.toThrow('unavailable');
    const large = harness(); large.requestRaw.mockResolvedValueOnce({ status: 200, headers: {}, body: Buffer.alloc(TEAM_CONVERSATION_FILE_MAX_BYTES + 1) });
    await expect(readTeamConversationFile({ chatId: 'chat', path: 'image.png' }, large.deps)).rejects.toThrow('unavailable');
    const swapped = harness(); swapped.getScope.mockReturnValueOnce('https://cp.example|other-account');
    await expect(readTeamConversationFile({ chatId: 'chat', path: 'image.png' }, swapped.deps)).rejects.toThrow('account changed');
  });

  it('同账号正常换票仍返回图片，换账号仍拒绝', async () => {
    const h = harness();
    credentials.current = { operator: 'operator', user: 'user', nodeId: 'node', nodeAccessToken: 'old-token' };
    const deps = { ...h.deps, getScope: conversationFileScope };
    h.teamRequest.mockImplementationOnce(async () => {
      credentials.current.nodeAccessToken = 'refreshed-token';
      return h.ticket;
    });
    expect((await readTeamConversationFile({ chatId: 'chat', path: 'image.png' }, deps)).mimeType).toBe('image/png');
    h.requestRaw.mockImplementationOnce(async () => {
      credentials.current.user = 'other-user';
      return { status: 200, headers: {}, body: h.png };
    });
    await expect(readTeamConversationFile({ chatId: 'chat', path: 'image.png' }, deps)).rejects.toThrow('account changed');
  });

  it('文件入口不接受节点URL、token和非法路径', () => {
    for (const input of [{ chatId: '../chat', path: 'x' }, { chatId: 'chat', path: 'x', token: 't' },
      { chatId: 'chat', path: 'x', nodeUrl: 'http://local' }, { chatId: 'chat', path: 'a\\b' }, { chatId: 'chat', path: 'a\0b' }]) {
      expect(() => parseTeamConversationFileInput(input)).toThrow();
    }
  });
});

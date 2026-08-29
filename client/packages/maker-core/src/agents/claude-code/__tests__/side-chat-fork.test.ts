import { describe, expect, it } from 'vitest';

import { resolveSideChatFork } from '../side-chat-fork';

describe('resolveSideChatFork', () => {
  it('首启且指定了宿主转录：分叉，且 forkSession 必为真', () => {
    const d = resolveSideChatFork({ ownSdkSessionId: null, vendorForkFrom: 'host-sdk' });
    expect(d).toEqual({ forkFrom: 'host-sdk', forkSession: true });
  });

  it('不变量：给出 resume 目标时永远伴随 forkSession', () => {
    // resume 到宿主转录却不 fork = 侧边对话的消息写进主任务转录，不可逆。
    for (const input of [
      { ownSdkSessionId: null, vendorForkFrom: 'host-sdk' },
      { ownSdkSessionId: undefined, vendorForkFrom: 'host-sdk', fresh: false },
    ]) {
      const d = resolveSideChatFork(input);
      expect(Boolean(d.forkFrom)).toBe(d.forkSession);
    }
  });

  it('已有自己的转录：不再分叉', () => {
    expect(resolveSideChatFork({ ownSdkSessionId: 'own', vendorForkFrom: 'host-sdk' })).toEqual({
      forkSession: false,
    });
  });

  it('fresh 重建：不分叉（那条路要干净起会话）', () => {
    expect(
      resolveSideChatFork({ ownSdkSessionId: null, fresh: true, vendorForkFrom: 'host-sdk' }),
    ).toEqual({ forkSession: false });
  });

  it('没传或传了脏值：不分叉', () => {
    expect(resolveSideChatFork({ ownSdkSessionId: null })).toEqual({ forkSession: false });
    expect(resolveSideChatFork({ ownSdkSessionId: null, vendorForkFrom: '' })).toEqual({
      forkSession: false,
    });
    expect(resolveSideChatFork({ ownSdkSessionId: null, vendorForkFrom: 42 })).toEqual({
      forkSession: false,
    });
  });
});

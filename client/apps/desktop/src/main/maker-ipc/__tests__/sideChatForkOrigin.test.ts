import { describe, expect, it, vi } from 'vitest';

import {
  applySideChatForkOrigin,
  shouldForkFromHostSession,
  withSideChatForkOrigin,
} from '../sideChatForkOrigin';

describe('shouldForkFromHostSession', () => {
  it('侧边对话首启：认', () => {
    expect(
      shouldForkFromHostSession({ source: 'side-chat', parentSessionId: 'host-1', sdkSessionId: null }),
    ).toBe(true);
  });

  it('已经有自己的转录：不再分叉', () => {
    // 这条是关键：首轮之后再分叉一次，等于把侧边对话自己聊出来的内容整段丢掉。
    expect(
      shouldForkFromHostSession({
        source: 'side-chat',
        parentSessionId: 'host-1',
        sdkSessionId: 'sdk-of-its-own',
      }),
    ).toBe(false);
  });

  it('普通任务不继承别人的上下文', () => {
    expect(
      shouldForkFromHostSession({ source: 'desktop', parentSessionId: 'host-1', sdkSessionId: null }),
    ).toBe(false);
  });

  it('没有宿主可挂：不分叉', () => {
    expect(
      shouldForkFromHostSession({ source: 'side-chat', parentSessionId: null, sdkSessionId: null }),
    ).toBe(false);
    expect(
      shouldForkFromHostSession({ source: 'side-chat', parentSessionId: '', sdkSessionId: null }),
    ).toBe(false);
  });
});

describe('withSideChatForkOrigin', () => {
  it('保留原有条目', () => {
    expect(withSideChatForkOrigin({ orcaRole: 'lead' }, 'host-sdk')).toEqual({
      orcaRole: 'lead',
      forkFromSdkSessionId: 'host-sdk',
    });
  });
});

describe('applySideChatForkOrigin', () => {
  const row = { source: 'side-chat', parentSessionId: 'host-1', sdkSessionId: null };

  it('宿主有转录：写进 createOpts', async () => {
    const co: { vendorOptions?: Record<string, unknown> } = {};
    await applySideChatForkOrigin(row, co, async () => 'host-sdk-id');

    expect(co.vendorOptions).toEqual({ forkFromSdkSessionId: 'host-sdk-id' });
  });

  it('宿主从没跑过：什么都不做，侧边对话以空白会话起', async () => {
    // 拿一个不存在的 resume id 去 spawn 只会让 SDK 报 "No conversation found"。
    const co: { vendorOptions?: Record<string, unknown> } = {};
    await applySideChatForkOrigin(row, co, async () => undefined);

    expect(co.vendorOptions).toBeUndefined();
  });

  it('不该分叉时连宿主都不去查', async () => {
    const resolve = vi.fn(async () => 'host-sdk-id');
    const co: { vendorOptions?: Record<string, unknown> } = {};
    await applySideChatForkOrigin({ ...row, sdkSessionId: 'own-sdk' }, co, resolve);

    expect(resolve).not.toHaveBeenCalled();
    expect(co.vendorOptions).toBeUndefined();
  });
});

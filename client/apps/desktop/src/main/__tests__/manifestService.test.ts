import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { productMode, profile, canary, requestMock } = vi.hoisted(() => ({
  productMode: { enabled: true },
  profile: { value: null as null | { serverUrl: string } },
  canary: { enabled: false },
  requestMock: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { isPackaged: true },
  net: { request: requestMock },
}));
vi.mock('../../shared/awbProductMode', () => ({
  isAwbProductModeEnabled: () => productMode.enabled,
}));
vi.mock('../awb/store', () => ({ readAwbProfile: () => profile.value }));
vi.mock('../clientEndpointsService', () => ({
  getClientEndpoint: () => 'https://cdn.example.test/desktop',
}));
vi.mock('../canaryFlagStore', () => ({ read: () => canary.enabled }));
vi.mock('../logger', () => ({
  createLogger: () => ({ info: vi.fn(), error: vi.fn() }),
}));

describe('resolveDesktopReleaseBaseUrl', () => {
  beforeEach(() => {
    productMode.enabled = true;
    profile.value = null;
    canary.enabled = false;
    requestMock.mockReset();
  });

  it('uses the AWB profile server client-updates path', async () => {
    profile.value = { serverUrl: 'https://awb.example.test/api/' };
    const { resolveDesktopReleaseBaseUrl } = await import('../manifestService');
    expect(resolveDesktopReleaseBaseUrl()).toBe('https://awb.example.test/api/client-updates');
  });

  it('returns null in AWB mode without a profile', async () => {
    const { resolveDesktopReleaseBaseUrl } = await import('../manifestService');
    expect(resolveDesktopReleaseBaseUrl()).toBeNull();
  });

  it('keeps the original CDN outside AWB product mode', async () => {
    productMode.enabled = false;
    const { resolveDesktopReleaseBaseUrl } = await import('../manifestService');
    expect(resolveDesktopReleaseBaseUrl()).toBe('https://cdn.example.test/desktop');
  });

  it('always requests the stable manifest from an AWB release source', async () => {
    class MockRequest extends EventEmitter {
      abort = vi.fn();
      end = vi.fn();
    }
    const request = new MockRequest();
    requestMock.mockReturnValue(request);
    profile.value = { serverUrl: 'https://awb.example.test' };
    canary.enabled = true;
    const { fetchManifest, resolveDesktopReleaseBaseUrl } = await import('../manifestService');

    void fetchManifest(undefined, undefined, resolveDesktopReleaseBaseUrl());

    expect(requestMock).toHaveBeenCalledWith(expect.stringMatching(
      /^https:\/\/awb\.example\.test\/client-updates\/manifest-[^/]+\.json\?t=\d+$/,
    ));
    expect(requestMock.mock.calls[0]?.[0]).not.toContain('-canary.json');
  });
});

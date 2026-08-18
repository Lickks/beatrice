import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => 'C:\\tmp' } }));
vi.mock('../../utils/atomicWriteFile', () => ({ atomicWriteFileSync: vi.fn() }));

import {
  awbCacheEndpointId,
  clearAwbProfile,
  onAwbProfileChanged,
  parseStoredAwbProfile,
  saveAwbProfile,
} from '../store';

const base = {
  user: 'user-1',
  operator: 'alice',
  displayName: 'Alice',
  controlAccessToken: 'control-secret-a',
  controlExpiresAt: 100,
  nodeId: 'node-a',
  nodeUrl: 'https://node-a.example',
  nodeAccessToken: 'node-secret-a',
  nodeExpiresAt: 200,
};

describe('awbCacheEndpointId', () => {
  it('uses node identity and operator while ignoring token rotation', () => {
    const a = awbCacheEndpointId(base);
    const b = awbCacheEndpointId({
      ...base,
      controlAccessToken: 'control-secret-b',
      nodeAccessToken: 'node-secret-b',
      nodeUrl: 'https://rotated-node-url.example',
    });
    expect(a).toBe(b);
    expect(a).toMatch(/^awb:[a-f0-9]{24}$/);
    expect(a).not.toMatch(/secret|alice|node-a/);
  });

  it('isolates operators and nodes', () => {
    const a = awbCacheEndpointId(base);
    expect(awbCacheEndpointId({ ...base, operator: 'bob' })).not.toBe(a);
    expect(awbCacheEndpointId({ ...base, nodeId: 'node-b' })).not.toBe(a);
  });
});

describe('AWB state compatibility boundary', () => {
  it('rejects the legacy single-server profile schema', () => {
    expect(() =>
      parseStoredAwbProfile({
        serverUrl: 'https://legacy.example',
        accessToken: 'legacy-token',
        operator: 'alice',
        displayName: 'Alice',
      }),
    ).toThrow(/user required/);
  });
});

describe('AWB profile change subscription', () => {
  it('notifies on save and clear, and supports unsubscribe', () => {
    const listener = vi.fn();
    const unsubscribe = onAwbProfileChanged(listener);
    saveAwbProfile(base);
    clearAwbProfile();
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    saveAwbProfile({ ...base, nodeId: 'node-b' });
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

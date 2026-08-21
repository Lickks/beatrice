import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => 'C:\\tmp' } }));
vi.mock('../../utils/atomicWriteFile', () => ({ atomicWriteFileSync: vi.fn() }));
vi.mock('../controlPlaneUrl', async () => {
  const actual = await vi.importActual<typeof import('../controlPlaneUrl')>('../controlPlaneUrl');
  return {
    ...actual,
    bakedInAwbControlPlaneUrl: () => 'http://baked-in.example.test',
  };
});

import {
  awbCacheEndpointId,
  clearAwbSessionCredentials,
  onAwbSessionCredentialsChanged,
  readAwbPublic,
  resolveAwbControlPlaneUrl,
  saveAwbSessionCredentials,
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

describe('AWB session credentials change subscription', () => {
  it('notifies on save and clear, and supports unsubscribe', () => {
    const listener = vi.fn();
    const unsubscribe = onAwbSessionCredentialsChanged(listener);
    saveAwbSessionCredentials(base);
    clearAwbSessionCredentials();
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    saveAwbSessionCredentials({ ...base, nodeId: 'node-b' });
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

describe('AWB control plane URL persistence', () => {
  it('keeps the last control plane URL after logout', () => {
    saveAwbSessionCredentials({
      ...base,
      controlPlaneUrl: 'http://lab.example.test:8788/',
    });
    expect(readAwbPublic().controlPlaneUrl).toBe('http://lab.example.test:8788');
    const afterLogout = clearAwbSessionCredentials();
    expect(afterLogout.configured).toBe(false);
    expect(afterLogout.controlPlaneUrl).toBe('http://lab.example.test:8788');
    expect(resolveAwbControlPlaneUrl(null, afterLogout.controlPlaneUrl)).toBe(
      'http://lab.example.test:8788',
    );
  });
});

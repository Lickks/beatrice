import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => 'C:\\tmp' },
}));

import { awbCacheEndpointId } from '../store';

const base = {
  accessToken: 'secret-token-a',
  operator: 'alice',
  displayName: 'Alice',
};

describe('awbCacheEndpointId', () => {
  it('normalizes server URL and ignores token rotation', () => {
    const a = awbCacheEndpointId({ ...base, serverUrl: 'HTTPS://Example.COM/api/' });
    const b = awbCacheEndpointId({
      ...base,
      serverUrl: 'https://example.com/api',
      accessToken: 'secret-token-b',
    });

    expect(a).toBe(b);
    expect(a).toMatch(/^awb:[a-f0-9]{24}$/);
    expect(a).not.toContain('secret-token');
    expect(a).not.toContain('alice');
  });

  it('isolates operators and server endpoints', () => {
    const a = awbCacheEndpointId({ ...base, serverUrl: 'https://example.com/api' });
    const otherOperator = awbCacheEndpointId({
      ...base,
      serverUrl: 'https://example.com/api',
      operator: 'bob',
    });
    const otherServer = awbCacheEndpointId({
      ...base,
      serverUrl: 'https://other.example/api',
    });

    expect(otherOperator).not.toBe(a);
    expect(otherServer).not.toBe(a);
  });
});

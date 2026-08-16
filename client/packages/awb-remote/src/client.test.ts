import { describe, expect, it, vi } from 'vitest';
import { AwbClient, AwbError } from './client.js';

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('AwbClient', () => {
  it('whoami via rpc', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(String(url)).toContain('/rpc');
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer tok');
      const body = JSON.parse(String(init?.body));
      expect(body.method).toBe('whoami');
      return jsonResponse({
        result: { kind: 'operator', name: 'alice', operator_id: 'op_1', display_name: 'Alice', personal_root: '/x' },
      });
    });
    const c = new AwbClient({
      serverUrl: 'http://127.0.0.1:8788/',
      accessToken: 'tok',
      fetch: fetchMock as unknown as typeof fetch,
    });
    const me = await c.whoami();
    expect(me.kind).toBe('operator');
    if (me.kind === 'operator') expect(me.name).toBe('alice');
  });

  it('raises AwbError on rpc error body', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ error: 'invalid or revoked token', code: 'auth_token_invalid' }, 401),
    );
    const c = new AwbClient({
      serverUrl: 'http://127.0.0.1:8788',
      accessToken: 'bad',
      fetch: fetchMock as unknown as typeof fetch,
    });
    await expect(c.whoami()).rejects.toMatchObject({
      name: 'AwbError',
      code: 'auth_token_invalid',
    } satisfies Partial<AwbError>);
  });

  it('eventsUrl embeds token query', () => {
    const c = new AwbClient({ serverUrl: 'http://h', accessToken: 't1' });
    const u = c.eventsUrl('sess_abc');
    expect(u).toContain('session_id=sess_abc');
    expect(u).toContain('token=t1');
  });

  it('fromProfile', () => {
    const c = AwbClient.fromProfile({
      server_url: 'https://awb.example',
      access_token: 'awb_x',
      operator: 'alice',
      display_name: 'Alice',
    });
    expect(c.serverUrl).toBe('https://awb.example');
    expect(c.accessToken).toBe('awb_x');
  });
});

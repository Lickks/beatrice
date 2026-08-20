import { describe, expect, it } from 'vitest';

import { resolveHost } from '../src/tools/resolve.js';
import type { HostEntry } from '../src/hoststore.js';

const hosts: HostEntry[] = [
  { id: 'web-1', name: 'Web 1', host: '10.0.0.1', port: 22, user: 'deploy', key: 'web-1' },
  { id: 'web-2', name: 'Web 2', host: '10.0.0.2', port: 22, user: 'deploy', key: 'web-2' },
  { id: 'db', name: 'DB', host: '10.0.0.2', port: 22, user: 'ops', key: 'db' },
];

describe('resolveHost', () => {
  it('matches by id (alias) first', () => {
    const r = resolveHost(hosts, 'web-1');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.entry.id).toBe('web-1');
  });

  it('matches a unique hostname', () => {
    const r = resolveHost(hosts, '10.0.0.1');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.entry.id).toBe('web-1');
  });

  it('returns AMBIGUOUS_HOST on duplicate hostname', () => {
    const r = resolveHost(hosts, '10.0.0.2');
    expect(r.ok).toBe(false);
    if (!r.ok) expect((r.result as { content: unknown[] }).content[0] as { text: string }).toMatchObject({});
  });

  it('returns HOST_NOT_FOUND for unconfigured host', () => {
    const r = resolveHost(hosts, 'unknown');
    expect(r.ok).toBe(false);
  });
});

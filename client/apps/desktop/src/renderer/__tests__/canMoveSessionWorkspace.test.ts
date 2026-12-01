import { describe, expect, it } from 'vitest';

import type { Session } from '../lib/ccAgent.types';
import { canMoveSessionWorkspace } from '../features/cc-agent/sidebar/canMoveSessionWorkspace';

const session = {
  id: 'solo', status: 'active', source: 'desktop', title: 'Existing conversation',
  agentKind: 'cc', workingDir: 'awb://project', remoteHostId: 'awb',
} as Session;

describe('canMoveSessionWorkspace', () => {
  it('allows an existing Solo conversation in an AWB or SSH project', () => {
    expect(canMoveSessionWorkspace(session)).toBe(true);
    expect(canMoveSessionWorkspace({
      ...session, agentKind: 'codex', workingDir: 'ssh://host/srv/app', remoteHostId: 'host',
    })).toBe(true);
  });

  it.each<Partial<Session>>([
    { deviceLinkDeviceId: 'device' },
    { status: 'archived' },
    { workingDir: '/tmp/local', remoteHostId: null },
    { source: 'scheduler' },
    { orcaRole: 'lead' },
    { worktreePath: '/tmp/worktree' },
  ])('rejects an unsupported Solo move source: %o', (patch) => {
    expect(canMoveSessionWorkspace({ ...session, ...patch })).toBe(false);
  });
});

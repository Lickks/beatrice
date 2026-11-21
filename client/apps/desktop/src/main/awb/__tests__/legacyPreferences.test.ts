import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '', confirm: vi.fn(() => 0) }));

vi.mock('electron', () => ({
  app: { getPath: () => state.dir, getLocale: () => 'zh-CN' },
  dialog: { showMessageBoxSync: state.confirm },
}));
vi.mock('../../appSessionState.js', async () => {
  const { createHash } = await import('node:crypto');
  return {
    LOCAL_DATA_OWNER_ID: 'local-v1',
    dataOwnerStorageKey: (id: string) => createHash('sha256').update(id).digest('hex').slice(0, 20),
  };
});
vi.mock('../../localDb/index.js', () => ({ getDbPathForUser: () => `${state.dir}/legacy.db` }));
vi.mock('../store.js', () => ({
  awbDataOwnerId: ({ user }: { user: string }) => user,
  readAwbState: () => ({ legacyRecoveryControlPlaneUrl: 'https://original.test' }),
  resolveAwbControlPlaneUrl: ({ controlPlaneUrl }: { controlPlaneUrl: string }) => controlPlaneUrl,
}));

import { hasConfirmedLegacyAwbPreferences, migrateLegacyAwbPreferences } from '../legacyPreferences.js';

it('confirms the device settings once, preserves edits and prevents another account from claiming them', () => {
  state.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-prefs-'));
  const ownerPath = (id: string) => path.join(state.dir, 'owners', createHash('sha256').update(id).digest('hex').slice(0, 20));
  const credentials = (user: string, controlPlaneUrl = 'https://original.test') => ({
    user, operator: user, displayName: user, nodeId: 'node', nodeUrl: 'https://node.test',
    nodeAccessToken: 'test', nodeExpiresAt: 1, controlPlaneUrl,
  });
  try {
    fs.writeFileSync(path.join(state.dir, 'legacy.db'), '');
    const legacy = ownerPath('local-v1');
    const account = ownerPath('account-a');
    fs.mkdirSync(legacy, { recursive: true });
    fs.mkdirSync(account, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'memory-settings.json'), '{"maker":false}');
    fs.writeFileSync(path.join(legacy, 'sidebar-settings.json'), '{"pinnedOrder":["old"]}');
    fs.writeFileSync(path.join(account, 'sidebar-settings.json'), '{"pinnedOrder":["new"]}');
    migrateLegacyAwbPreferences(credentials('wrong-server', 'https://other.test'));
    expect(state.confirm).not.toHaveBeenCalled();
    migrateLegacyAwbPreferences(credentials('account-a'));
    migrateLegacyAwbPreferences(credentials('account-b'));
    expect(state.confirm).toHaveBeenCalledTimes(1);
    expect(hasConfirmedLegacyAwbPreferences('account-a')).toBe(true);
    expect(hasConfirmedLegacyAwbPreferences('account-b')).toBe(false);
    expect(fs.readFileSync(path.join(account, 'memory-settings.json'), 'utf8')).toBe('{"maker":false}');
    expect(fs.readFileSync(path.join(account, 'sidebar-settings.json'), 'utf8')).toBe('{"pinnedOrder":["new"]}');
    expect(fs.readFileSync(path.join(legacy, 'sidebar-settings.json'), 'utf8')).toBe('{"pinnedOrder":["old"]}');
  } finally {
    fs.rmSync(state.dir, { recursive: true, force: true });
  }
});

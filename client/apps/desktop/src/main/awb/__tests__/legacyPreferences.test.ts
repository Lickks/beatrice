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

it('does not ask the user to assign shared settings and honors a completed claim only for its owner', () => {
  state.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-prefs-'));
  const credentials = (user: string, controlPlaneUrl = 'https://original.test') => ({
    user, operator: user, displayName: user, nodeId: 'node', nodeUrl: 'https://node.test',
    nodeAccessToken: 'test', nodeExpiresAt: 1, controlPlaneUrl,
  });
  const marker = path.join(state.dir, 'legacy-awb-preferences-owner-v1.json');
  const ownerKey = createHash('sha256').update('account-a').digest('hex').slice(0, 20);
  try {
    fs.writeFileSync(path.join(state.dir, 'legacy.db'), '');
    migrateLegacyAwbPreferences(credentials('account-a'));
    expect(hasConfirmedLegacyAwbPreferences('account-a')).toBe(false);
    expect(fs.existsSync(marker)).toBe(false);
    fs.writeFileSync(marker, JSON.stringify({ ownerKey, filesComplete: true, exclusive: true }));
    migrateLegacyAwbPreferences(credentials('account-a'));
    expect(hasConfirmedLegacyAwbPreferences('account-a')).toBe(false);
    fs.writeFileSync(marker, JSON.stringify({ ownerKey, filesComplete: true }));
    migrateLegacyAwbPreferences(credentials('account-b'));
    expect(hasConfirmedLegacyAwbPreferences('account-b')).toBe(false);
    migrateLegacyAwbPreferences(credentials('account-a','https://other.test'));
    expect(hasConfirmedLegacyAwbPreferences('account-a')).toBe(false);
    migrateLegacyAwbPreferences(credentials('account-a'));
    expect(hasConfirmedLegacyAwbPreferences('account-a')).toBe(true);
    expect(state.confirm).not.toHaveBeenCalled();
  } finally {
    fs.rmSync(state.dir, { recursive: true, force: true });
  }
});

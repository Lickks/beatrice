import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canReuseRenderer } from './dev_renderer_check.mjs';

test('renderer changes can share a running desktop alongside docs and test changes', () => {
  assert.equal(canReuseRenderer(['client/apps/desktop/src/renderer/App.tsx', 'acceptance/desktop/teamchat.test.mjs',
    'docs/guides/研发测试说明.md']), true);
});

test('main, preload, shared, dependency and startup changes require a restart', () => {
  for (const input of [
    'client/apps/desktop/src/main/index.ts',
    'client/apps/desktop/src/preload/preload.ts',
    'client/apps/desktop/src/shared/paths.ts',
    'client/bun.lock',
    'client/scripts/restart-desktop-remote.mjs',
  ]) {
    assert.equal(canReuseRenderer(['client/apps/desktop/src/renderer/App.tsx', input]), false, input);
  }
});

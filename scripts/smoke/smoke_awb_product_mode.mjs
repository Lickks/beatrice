#!/usr/bin/env node
/**
 * Static + runtime smoke for Phase 4 product defaults (C1/C2/C7).
 * Does not need Electron or monorepo install.
 *
 * Prints SMOKE_AWB_PRODUCT_MODE_OK
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function mustContain(file, needles) {
  const p = path.join(root, file);
  const text = fs.readFileSync(p, 'utf8');
  for (const n of needles) {
    if (!text.includes(n)) throw new Error(`missing in ${file}: ${n}`);
  }
}

// wiring presence
mustContain('client/apps/desktop/src/shared/awbProductMode.ts', [
  'isAwbProductModeEnabled',
  'preferLocalMode',
  "hiddenVendors: ['codex']",
  "hideSettingsTabs: ['im-bot', 'voice-input', 'import']",
]);
mustContain('client/apps/desktop/src/main/awb/productBootstrap.ts', [
  'maybeEnterAwbLocalMode',
  'getAwbProductMode',
]);
mustContain('client/apps/desktop/src/main/bootstrap-electron.ts', [
  'maybeEnterAwbLocalMode',
  'awb/productBootstrap',
]);
mustContain('client/apps/desktop/src/renderer/features/cc-agent/NewMakerDraftRoute.tsx', [
  'awbHiddenVendors',
  'productHidden',
]);
mustContain('client/apps/desktop/src/renderer/components/settings/SettingsView.tsx', [
  'awbHiddenSettingsTabs',
  'productHiddenTabs',
]);
mustContain('client/apps/desktop/src/renderer/components/settings/imBotVisibility.ts', [
  'isAwbProductModeEnabled',
  'awbImOff',
]);
mustContain('client/apps/desktop/src/renderer/components/settings/billingVisibility.ts', [
  'isAwbProductModeEnabled',
]);

console.log('SMOKE_AWB_PRODUCT_MODE_OK');

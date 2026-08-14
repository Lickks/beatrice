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

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function mustContain(file, needles) {
  const p = path.join(root, file);
  const text = fs.readFileSync(p, 'utf8');
  for (const n of needles) {
    if (!text.includes(n)) throw new Error(`missing in ${file}: ${n}`);
  }
}

// wiring presence
mustContain('beatrice/apps/desktop/src/shared/awbProductMode.ts', [
  'isAwbProductModeEnabled',
  'preferLocalMode',
  "hiddenVendors: ['codex', 'pi']",
  "hideSettingsTabs: ['im-bot', 'billing']",
]);
mustContain('beatrice/apps/desktop/src/main/awb/productBootstrap.ts', [
  'maybeEnterAwbLocalMode',
  'preferLocalMode',
]);
mustContain('beatrice/apps/desktop/src/main/bootstrap-electron.ts', [
  'maybeEnterAwbLocalMode',
  'awb/productBootstrap',
]);
mustContain('beatrice/apps/desktop/src/renderer/features/cc-agent/NewMakerDraftRoute.tsx', [
  'awbHiddenVendors',
  'productHidden',
]);
mustContain('beatrice/apps/desktop/src/renderer/components/settings/SettingsView.tsx', [
  'awbHiddenSettingsTabs',
  'productHiddenTabs',
]);
mustContain('beatrice/apps/desktop/src/renderer/components/settings/imBotVisibility.ts', [
  'isAwbProductModeEnabled',
  'awbImOff',
]);
mustContain('beatrice/apps/desktop/src/renderer/components/settings/billingVisibility.ts', [
  'isAwbProductModeEnabled',
]);

// runtime behavior via strip-types (file:// required on Windows)
const moduleUrl = pathToFileURL(
  path.join(root, 'beatrice/apps/desktop/src/shared/awbProductMode.ts'),
).href;
const r = spawnSync(
  process.execPath,
  [
    '--experimental-strip-types',
    '-e',
    `
import { isAwbProductModeEnabled, getAwbProductMode, awbHiddenVendors, awbHiddenSettingsTabs } from ${JSON.stringify(moduleUrl)};
delete process.env.AWB_PRODUCT_MODE;
delete process.env.CINDY_AWB_PRODUCT;
if (!isAwbProductModeEnabled()) throw new Error('default on');
const m = getAwbProductMode();
if (!m.preferLocalMode) throw new Error('prefer local');
if (!awbHiddenVendors().includes('codex') || !awbHiddenVendors().includes('pi')) throw new Error('hide vendors');
if (!awbHiddenSettingsTabs().includes('im-bot') || !awbHiddenSettingsTabs().includes('billing')) throw new Error('hide tabs');
process.env.AWB_PRODUCT_MODE = '0';
if (isAwbProductModeEnabled()) throw new Error('off failed');
if (awbHiddenVendors().length !== 0) throw new Error('vendors not cleared');
process.env.AWB_PRODUCT_MODE = '1';
if (!isAwbProductModeEnabled()) throw new Error('on failed');
console.log('runtime-ok');
`,
  ],
  { encoding: 'utf8', cwd: root },
);
if (r.status !== 0) {
  console.error(r.stdout || '');
  console.error(r.stderr || '');
  throw new Error(`runtime check failed: ${r.status}`);
}
if (!String(r.stdout).includes('runtime-ok')) throw new Error('no runtime-ok');

console.log('SMOKE_AWB_PRODUCT_MODE_OK');

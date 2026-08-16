import { describe, expect, it } from 'vitest';
import JSZip from 'jszip';

import { parsePluginManifestJson, validatePluginZip } from '../validatePluginPackage';

describe('parsePluginManifestJson', () => {
  it('requires name and description', () => {
    expect(() => parsePluginManifestJson('{')).toThrow(/JSON/);
    expect(() => parsePluginManifestJson(JSON.stringify({ name: 'demo-plugin' }))).toThrow(/description/);
    expect(parsePluginManifestJson(JSON.stringify({ name: 'demo-plugin', description: 'D' }))).toEqual({
      name: 'demo-plugin',
      description: 'D',
    });
  });
});

describe('validatePluginZip', () => {
  it('rejects folder name mismatch', async () => {
    const zip = new JSZip();
    zip.file(
      'other/.claude-plugin/plugin.json',
      JSON.stringify({ name: 'demo-plugin', description: 'D' }),
    );
    const buf = Buffer.from(await zip.generateAsync({ type: 'nodebuffer' }));
    await expect(validatePluginZip(buf)).rejects.toThrow(/不一致/);
  });
});

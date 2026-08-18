import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const desktopRoot = path.resolve(__dirname, '../../../../..');

function source(relativePath: string): string {
  return fs.readFileSync(path.join(desktopRoot, relativePath), 'utf8');
}

describe('AWB login renderer boundary', () => {
  it('renders only operator and password inputs', () => {
    const login = source('src/renderer/components/login/LoginPage.tsx');
    expect(login).not.toContain('awbServerUrl');
    expect(login).not.toContain('serverUrlPlaceholder');
    expect(login).not.toContain('invalidServerUrl');
    expect(login).toContain('await api.login(operator, awbPassword)');
  });

  it('exposes a two-argument login IPC without endpoint or token fields', () => {
    const preload = source('src/preload/preload.ts');
    const types = source('src/renderer/vite-env.d.ts');
    const shared = source('src/shared/awbProfile.ts');
    expect(preload).toContain("ipcRenderer.invoke('awb:login', operator, password)");
    expect(preload).not.toContain("ipcRenderer.invoke('awb:login', serverUrl");
    expect(types).not.toMatch(/login:\s*\(\s*serverUrl/);
    expect(shared).not.toMatch(/accessToken|nodeUrl|controlAccessToken|nodeAccessToken/);
  });
});

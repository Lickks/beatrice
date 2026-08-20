import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  readHosts,
  readKnownHosts,
  readPrivateKey,
  sshBaseDir,
  writeKnownHost,
} from '../src/hoststore.js';

function makeHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'be-ssh-'));
}

describe('hoststore', () => {
  it('returns empty hosts when inventory missing or unreadable', () => {
    const home = makeHome();
    expect(readHosts(home)).toEqual([]);
    expect(readKnownHosts(home)).toEqual({});
  });

  it('reads hosts.json inventory', () => {
    const home = makeHome();
    const dir = sshBaseDir(home);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'hosts.json'),
      JSON.stringify([
        { id: 'web-1', name: 'Web 1', host: '10.0.0.1', port: 22, user: 'deploy', key: 'web-1' },
      ]),
    );
    const hosts = readHosts(home);
    expect(hosts).toHaveLength(1);
    expect(hosts[0].id).toBe('web-1');
  });

  it('reads private key from keys/<id>', () => {
    const home = makeHome();
    const dir = sshBaseDir(home);
    fs.mkdirSync(path.join(dir, 'keys'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'keys', 'web-1'), 'PRIVATE');
    const entry = { id: 'web-1', name: 'x', host: 'h', port: 22, user: 'u', key: 'web-1' };
    expect(readPrivateKey(entry, home)).toBe('PRIVATE');
    expect(readPrivateKey({ ...entry, key: 'missing' }, home)).toBeNull();
  });

  it('TOFU known_hosts write + read round-trips', () => {
    const home = makeHome();
    writeKnownHost(home, '10.0.0.1', 'AAA');
    writeKnownHost(home, '10.0.0.1:22', 'AAA');
    expect(readKnownHosts(home)['10.0.0.1']).toBe('AAA');
    expect(readKnownHosts(home)['10.0.0.1:22']).toBe('AAA');
  });
});

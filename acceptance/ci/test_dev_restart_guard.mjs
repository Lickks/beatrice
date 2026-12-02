import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import guard from './dev_restart_guard.cjs';

test('reuses an open development window and waits for a pending startup', () => {
  const userData = 'C:/Users/Test/AppData/Roaming/Beatrice-dev';
  const expected = { rootDir: 'D:/Beatrice/client' };
  const other = { userDataDir: 'C:/Users/Test/AppData/Roaming/Beatrice', ready: true };
  assert.equal(guard.sharedDevState({ expected, instances: [other] }, userData), 'stopped');
  assert.equal(guard.sharedDevState({ expected, instances: [{ ...other, rootDir: expected.rootDir }] },
    userData), 'conflict');
  assert.equal(guard.sharedDevState({ expected, instances: [other, {
    userDataDir: userData.replaceAll('/', '\\'), ready: true,
  }] }, userData), 'ready');
  assert.equal(guard.sharedDevState({ expected, instances: [{
    userDataDir: null, rootDir: expected.rootDir, state: 'starting', source: 'process-scan',
  }] }, userData), 'unready');
  assert.equal(guard.sharedDevState({ expected, instances: [{
    userDataDir: userData, state: 'ready', ready: false, processObserved: true,
  }] }, userData), 'unready');
  assert.equal(guard.sharedDevState({ expected, instances: [{
    userDataDir: userData, state: 'starting', source: 'record', updatedAtMs: 1000,
  }] }, userData, 301_000), 'stopped');
});

test('the start check accepts whoami output for an older running commit and fails closed on scan errors', (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'beatrice-dev-start-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, 'scripts'));
  writeFileSync(path.join(cwd, 'scripts', 'desktop-whoami.mjs'), `
    const ready = process.env.TEST_DEV_STATE === 'ready';
    console.log(JSON.stringify({
      processScanOk: process.env.TEST_DEV_STATE !== 'unknown',
      expected: { rootDir: process.cwd() },
      instances: ready ? [{ userDataDir: process.argv.at(-1), ready }] : [],
    }));
    process.exitCode = 1;
  `);
  for (const [state, status] of [['ready', 3], ['stopped', 0], ['unknown', 1]]) {
    const script = fileURLToPath(new URL('./dev_restart_guard.cjs', import.meta.url));
    const result = spawnSync(process.execPath, [script, '--check-start'], {
      cwd, encoding: 'utf8', env: { ...process.env, APPDATA: cwd, TEST_DEV_STATE: state },
    });
    assert.equal(result.status, status, result.stderr);
  }
});

test('Windows lock blocks both restart calls in a saved task after switching away from the guard', {
  skip: process.platform === 'win32' ? 'shell fixture emulates Git Bash on Unix' : false,
}, (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'beatrice dev guard '));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, 'bin'));
  mkdirSync(path.join(cwd, 'acceptance', 'ci'), { recursive: true });
  for (const file of ['dev_lock.sh', 'dev_restart_guard.cjs']) {
    copyFileSync(new URL(file, import.meta.url), path.join(cwd, 'acceptance', 'ci', file));
  }
  writeFileSync(path.join(cwd, 'bin', 'uname'), '#!/bin/sh\necho MINGW64_NT\n', { mode: 0o755 });
  writeFileSync(path.join(cwd, 'bin', 'cygpath'), '#!/bin/sh\nprintf "%s\\n" "$2"\n', { mode: 0o755 });
  for (const name of ['.old-task-restart-desktop-remote.mjs', 'restart-desktop-remote.mjs']) {
    writeFileSync(path.join(cwd, name), 'console.error("legacy script entered"); process.exit(41);\n');
  }
  const result = spawnSync('sh', ['acceptance/ci/dev_lock.sh', 'sh', '-s'], {
    cwd, encoding: 'utf8',
    env: { ...process.env, PATH: `${path.join(cwd, 'bin')}:${process.env.PATH}`,
      ACC_DEV_LOCK_DIR: path.join(cwd, 'locked'), ACC_LOCK_WAIT: '0', NODE_OPTIONS: '' },
    input: [
      'rm acceptance/ci/dev_restart_guard.cjs',
      'trap \'node restart-desktop-remote.mjs --kill-only; echo restore:$?\' EXIT',
      'node .old-task-restart-desktop-remote.mjs --isolated=dev --wait-ready',
      'echo candidate:$?',
      'node -e "console.log(\'walkthrough still works\')"',
    ].join('\n') + '\n',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /candidate:78/);
  assert.match(result.stdout, /restore:78/);
  assert.match(result.stdout, /walkthrough still works/);
  assert.doesNotMatch(result.stderr, /legacy script entered/);
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const renderer = 'client/apps/desktop/src/renderer';
const launcher = 'client/scripts/restart-desktop-remote.mjs';
const capabilities = 'client/packages/lizi-mcps/src/xdt-helper/capabilities.ts';

function fixture(t) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'beatrice-renderer-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (command, args, env = {}) =>
    spawnSync(command, args, { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
  const git = (...args) => {
    const result = run('git', args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  function write(file, content) {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    writeFileSync(path.join(cwd, file), content);
  }
  function commit() {
    git('add', '.');
    git('commit', '-m', 'fixture');
    return git('rev-parse', 'HEAD');
  }

  git('init', '-b', 'Beatrice');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@beatrice.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  write('acceptance/ci/dev_renderer_check.mjs', '');
  copyFileSync(new URL('./dev_renderer_check.mjs', import.meta.url),
    path.join(cwd, 'acceptance/ci/dev_renderer_check.mjs'));
  write('client/scripts/desktop-whoami.mjs', `
    import path from 'node:path';
    console.log(JSON.stringify({ instances: [{
      ready: true, isolated: true, profileKind: 'isolated-sandbox', region: 'global',
      userDataDir: process.argv.at(-1), rootDir: path.resolve('client'),
      mode: 'remote', pid: 123, commit: process.env.LIVE_COMMIT,
    }] }));
  `);
  write('acceptance/desktop/drive.mjs', `
    import { readFileSync } from 'node:fs';
    import assert from 'node:assert/strict';
    assert.equal(readFileSync('${renderer}/App.tsx', 'utf8'), 'candidate\\n');
    assert.equal(readFileSync('${launcher}', 'utf8'), '300 seconds\\n');
    assert.equal(readFileSync('${capabilities}', 'utf8'), 'current help\\n');
    assert.equal(readFileSync('acceptance/ci/team_resource_watch.py', 'utf8'), 'current watcher\\n');
    process.exitCode = Number(process.argv[2]);
  `);
  write(`${renderer}/App.tsx`, 'original\n');
  write(launcher, '120 seconds\n');
  write(capabilities, 'old help\n');
  const base = commit();
  const check = (candidate, live, driveExit = 0) =>
    run(process.execPath, ['acceptance/ci/dev_renderer_check.mjs', candidate, String(driveExit)], {
      ACC_DEV_LOCK_HELD: '1', APPDATA: cwd, LIVE_COMMIT: live,
    });
  return { git, write, commit, base, check };
}

test('an older UI candidate keeps the current runtime and restores the checkout after success or failure', (t) => {
  const { git, write, commit, check } = fixture(t);
  git('switch', '-c', 'candidate');
  write(`${renderer}/App.tsx`, 'candidate\n');
  const candidate = commit();
  git('switch', 'Beatrice');
  write(capabilities, 'current help\n');
  const live = commit();
  write(launcher, '300 seconds\n');
  write('acceptance/ci/team_resource_watch.py', 'current watcher\n');
  const original = commit();
  const current = check('--check-current', live);
  assert.equal(current.status, 0, current.stderr);
  assert.match(current.stdout, /PID 123/);

  for (const status of [0, 4]) {
    const result = check(candidate, live, status);
    assert.equal(result.status, status, result.stderr);
    assert.match(result.stdout, /PID 123/);
    assert.equal(git('rev-parse', 'HEAD'), original);
    assert.equal(git('branch', '--show-current'), 'Beatrice');
    assert.equal(git('status', '--porcelain'), '');
  }
});

test('runtime changes in the candidate or the running baseline report the specific path', (t) => {
  const { git, write, commit, base, check } = fixture(t);
  git('switch', '-c', 'candidate');
  write('client/apps/desktop/src/preload/preload.ts', 'new preload\n');
  const candidate = commit();
  git('switch', 'Beatrice');

  const result = check(candidate, base);
  assert.equal(result.status, 78, result.stderr);
  assert.match(result.stderr, /client\/apps\/desktop\/src\/preload\/preload.ts/);
  assert.equal(git('rev-parse', 'HEAD'), base);

  write(capabilities, 'current help\n');
  const original = commit();
  const mismatch = check(original, base);
  assert.equal(mismatch.status, 78, mismatch.stderr);
  assert.match(mismatch.stderr, /运行实例和当前检出/);
  assert.match(mismatch.stderr, /xdt-helper\/capabilities.ts/);
  assert.equal(git('rev-parse', 'HEAD'), original);
});

test('a conflicting renderer change leaves the branch and working tree intact', (t) => {
  const { git, write, commit, base, check } = fixture(t);
  git('switch', '-c', 'candidate');
  write(`${renderer}/App.tsx`, 'candidate\n');
  const candidate = commit();
  git('switch', 'Beatrice');
  write(`${renderer}/App.tsx`, 'conflict\n');
  const original = commit();

  const result = check(candidate, base);
  assert.equal(result.status, 78, result.stderr);
  assert.match(result.stderr, /冲突/);
  assert.equal(git('rev-parse', 'HEAD'), original);
  assert.equal(git('status', '--porcelain'), '');
});

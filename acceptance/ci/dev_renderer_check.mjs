// Run under dev_lock.sh. The check must assert the expected renderer behavior.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const renderer = 'client/apps/desktop/src/renderer/';
const commitPattern = /^[a-f0-9]{40}$/;

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: repo, encoding: 'utf8', ...options });
  if (result.error) throw result.error;
  return result;
}

function git(...args) {
  const result = run('git', args);
  if (result.status !== 0) throw new Error(result.stderr.trim() || `git ${args[0]} failed`);
  return result.stdout;
}

export function canReuseRenderer(changes) {
  return changes.every((file) =>
    file.startsWith(renderer) ||
    file.startsWith('docs/') ||
    file.startsWith('acceptance/desktop/') ||
    file === '.agents/skills/beatrice-desktop-drive/SKILL.md' ||
    file === 'acceptance/ci/dev_renderer_check.mjs' ||
    file === 'acceptance/ci/test_dev_renderer_check.mjs' ||
    file === 'acceptance/用例清单.md');
}

function compatible(base, target) {
  return canReuseRenderer(git('diff', '--name-only', '--no-renames', '-z', base, target).split('\0').filter(Boolean));
}

function check(commit, script) {
  if (process.env.ACC_DEV_LOCK_HELD !== '1') throw new Error('请先通过 dev_lock.sh 取得本机开发锁。');
  if (!commitPattern.test(commit || '') || !script) throw new Error('请提供完整提交号和桌面走查脚本路径。');
  if (git('status', '--porcelain', '--untracked-files=no').trim()) throw new Error('本机有未提交的改动。');
  if (!process.env.APPDATA) throw new Error('此入口用于 Windows 本机 Beatrice-dev。');
  const original = git('rev-parse', 'HEAD').trim();
  const branch = run('git', ['symbolic-ref', '--quiet', '--short', 'HEAD']).stdout.trim();
  const userData = path.resolve(process.env.APPDATA, 'Beatrice-dev');
  const report = JSON.parse(run(process.execPath, ['client/scripts/desktop-whoami.mjs', '--json',
    '--user-data-dir', userData]).stdout);
  const live = report.instances.filter((instance) => instance.ready && instance.isolated &&
    instance.profileKind === 'isolated-sandbox' && instance.region === 'global' &&
    instance.userDataDir && path.resolve(instance.userDataDir).toLowerCase() === userData.toLowerCase() &&
    instance.mode === 'remote' && !instance.passive && commitPattern.test(instance.commit || ''));
  if (live.length !== 1 || !compatible(original, commit) || !compatible(live[0].commit, commit)) {
    console.error('当前实例或改动无法安全复用，请按本机手册核对后走重启验证。');
    return 78;
  }
  if (commit !== original) git('switch', '--detach', commit);
  try {
    if (git('rev-parse', 'HEAD').trim() !== commit) throw new Error('取证提交不匹配。');
    console.log(`复用 Beatrice-dev PID ${live[0].pid} 验证 ${commit}`);
    const result = run(process.execPath, ['acceptance/desktop/drive.mjs', script], { stdio: 'inherit' });
    return result.status ?? 1;
  } finally {
    if (commit !== original) {
      if (branch) git('switch', branch);
      else git('switch', '--detach', original);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = check(process.argv[2], process.argv[3]);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

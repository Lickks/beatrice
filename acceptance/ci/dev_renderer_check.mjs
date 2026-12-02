// Run under dev_lock.sh. The check must assert the expected renderer behavior.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const renderer = 'client/apps/desktop/src/renderer/';
const commitPattern = /^[a-f0-9]{40}$/;
const temporaryCommitPrefix = 'Temporary renderer verification of ';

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

function changedPaths(base, target) {
  return git('diff', '--name-only', '--no-renames', '-z', base, target).split('\0').filter(Boolean);
}

function affectsDesktopRuntime(file) {
  return file.startsWith('client/') && !file.startsWith(renderer) &&
    file !== 'client/scripts/restart-desktop-remote.mjs' &&
    file !== 'client/scripts/desktop-whoami.mjs';
}

function readyInstances(userData) {
  const report = JSON.parse(run(process.execPath, ['client/scripts/desktop-whoami.mjs', '--json',
    '--user-data-dir', userData]).stdout);
  return report.instances.filter((instance) => instance.ready && instance.isolated &&
    instance.profileKind === 'isolated-sandbox' && instance.region === 'global' &&
    instance.userDataDir && path.resolve(instance.userDataDir).toLowerCase() === userData.toLowerCase() &&
    instance.rootDir && path.resolve(instance.rootDir).toLowerCase() === path.resolve(repo, 'client').toLowerCase() &&
    instance.mode === 'remote' && !instance.passive && commitPattern.test(instance.commit || ''));
}

function prepareRendererCommit(original, base, candidate) {
  const directory = mkdtempSync(path.join(tmpdir(), 'beatrice-renderer-'));
  try {
    const patch = path.join(directory, 'renderer.patch');
    git('diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv',
      `--output=${patch}`, base, candidate, '--', renderer);
    const options = { env: { ...process.env, GIT_INDEX_FILE: path.join(directory, 'index') } };
    const read = run('git', ['read-tree', original], options);
    if (read.status !== 0) throw new Error(read.stderr.trim());
    const apply = run('git', ['apply', '--3way', '--cached', patch], options);
    if (apply.status !== 0) {
      console.error(`候选界面改动无法应用到当前检出，请先同步并处理冲突。\n${apply.stderr.trim()}`);
      return null;
    }
    const tree = run('git', ['write-tree'], options);
    if (tree.status !== 0) throw new Error(tree.stderr.trim());
    if (tree.stdout.trim() === git('rev-parse', `${original}^{tree}`).trim()) return original;
    return git('-c', 'user.name=Beatrice Dev Check', '-c', 'user.email=dev-check@beatrice.invalid',
      '-c', 'commit.gpgsign=false', 'commit-tree', tree.stdout.trim(), '-p', original,
      '-m', `${temporaryCommitPrefix}${candidate}`).trim();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function check(commit, script) {
  if (process.env.ACC_DEV_LOCK_HELD !== '1') throw new Error('请先通过 dev_lock.sh 取得本机开发锁。');
  const checkCurrent = commit === '--check-current';
  if (!checkCurrent && (!commitPattern.test(commit || '') || !script)) {
    throw new Error('请提供完整提交号和桌面走查脚本路径。');
  }
  if (git('status', '--porcelain', '--untracked-files=no').trim()) throw new Error('本机有未提交的改动。');
  if (!process.env.APPDATA) throw new Error('此入口用于 Windows 本机 Beatrice-dev。');
  const original = git('rev-parse', 'HEAD').trim();
  const branch = run('git', ['symbolic-ref', '--quiet', '--short', 'HEAD']).stdout.trim();
  if (!branch && git('show', '-s', '--format=%s', original).startsWith(temporaryCommitPrefix)) {
    throw new Error('上次取证的临时检出尚未恢复。请按上次日志切回原检出后再试。');
  }
  const userData = path.resolve(process.env.APPDATA, 'Beatrice-dev');
  const base = checkCurrent ? original : git('merge-base', original, commit).trim();
  const taskChanges = checkCurrent ? [] : changedPaths(base, commit);
  const taskBlockers = taskChanges.filter(affectsDesktopRuntime);
  if (taskBlockers.length) {
    console.error(`候选包含界面以外的客户端运行差异，请确认本轮是否需要验证这些改动：\n${taskBlockers.join('\n')}`);
    return 78;
  }
  const live = readyInstances(userData);
  if (live.length !== 1) {
    console.error('本机检出没有唯一就绪的 Beatrice-dev。请核对实例归属和启动状态。');
    return 78;
  }
  const [instance] = live;
  const baselineBlockers = changedPaths(instance.commit, original).filter(affectsDesktopRuntime);
  if (baselineBlockers.length) {
    console.error(`运行实例和当前检出的客户端运行文件不同，请核对验证基线：\n${baselineBlockers.join('\n')}`);
    return 78;
  }
  if (checkCurrent) {
    console.log(`Beatrice-dev PID ${instance.pid} 已就绪，客户端运行文件与当前检出一致。`);
    return 0;
  }
  const target = taskChanges.some((file) => file.startsWith(renderer))
    ? prepareRendererCommit(original, base, commit)
    : original;
  if (!target) return 78;
  if (target !== original) {
    console.log(`本机原检出 ${branch ? `${branch}@` : ''}${original}，临时界面提交 ${target}。`);
    git('switch', '--detach', target);
  }
  try {
    console.log(`复用 Beatrice-dev PID ${instance.pid}，在 ${original} 上验证 ${commit} 的界面改动。`);
    const result = run(process.execPath, ['acceptance/desktop/drive.mjs', script], { stdio: 'inherit' });
    if (result.status === 0 && !readyInstances(userData).some((current) =>
      current.pid === instance.pid && current.startedAtMs === instance.startedAtMs)) {
      throw new Error('走查前后的 Beatrice-dev 实例不同，本轮不能作为热更新验证。');
    }
    return result.status ?? 1;
  } finally {
    if (target !== original) {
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

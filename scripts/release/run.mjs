import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { delivery, verifyClient, verifyServer } from './verify.mjs';
import { updateRelease } from './publish.mjs';
import { packageReady } from './package-notice.mjs';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const macWorkflow = 'beatrice-macos.yml';
const targets = {
  'linux-x64': version => [`beatrice-${version}-amd64.deb`, `beatrice-${version}-linux-x64.tar.gz`, 'build-info.json'],
  server: version => [`beatrice-release-${version}.tar.gz`, `beatrice-release-${version}.tar.gz.sha256`, 'manifest.json'],
};
const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const exists = async file => fs.access(file).then(() => true, () => false);

function command(name, args, cwd = repo) {
  const result = spawnSync(name, args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${name} 退出 ${result.status}：${result.stderr.trim().slice(-1600)}`);
  return result.stdout.trim();
}

const git = args => command('git', args);
const glab = args => command('glab', ['api', ...args]);

function gitlabCandidate(commit) {
  git(['fetch', 'origin', 'refs/heads/Beatrice']);
  git(['merge-base', '--is-ancestor', commit, 'FETCH_HEAD']);
  const ref = `beatrice-release-candidate-${commit}`;
  const endpoint = `projects/:id/repository/tags/${ref}`;
  const readTag = () => JSON.parse(glab([endpoint]));
  let tag;
  try {
    tag = readTag();
  } catch (error) {
    if (!/HTTP 404|404 Tag Not Found/i.test(error.message)) throw error;
    try {
      tag = JSON.parse(glab(['projects/:id/repository/tags', '-X', 'POST', '-f', `tag_name=${ref}`, '-f', `ref=${commit}`]));
    } catch (createError) {
      try {
        tag = readTag();
      } catch {
        throw createError;
      }
    }
  }
  assert.equal(tag.commit?.id, commit, `GitLab 候选标签指向了其他提交 ${ref}`);
  return ref;
}

async function logged(name, args, file, options = {}) {
  const output = await fs.open(file, 'a');
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(name, args, { cwd: repo, windowsHide: true, ...options, stdio: ['ignore', output.fd, output.fd] });
      child.on('error', reject);
      child.on('close', (code, signal) => {
        if (code === 0) resolve();
        else reject(new Error(`${name} 退出 ${code ?? signal}。日志 ${file}`));
      });
    });
  } finally {
    await output.close();
  }
}

async function download(endpoint, file) {
  const tmp = `${file}.part`;
  const fd = await fs.open(tmp, 'w');
  try {
    const result = spawnSync('glab', ['api', endpoint],
      { cwd: repo, stdio: ['ignore', fd.fd, 'pipe'], encoding: 'utf8', windowsHide: true });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, `下载失败 ${endpoint}：${result.stderr}`);
  } finally {
    await fd.close();
  }
  await fs.rename(tmp, file);
}

function checkConfig(config) {
  assert.match(config.version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  for (const sha of [config.commit, config.clientBase, config.serverBase, ...config.requiredCommits ?? []]) {
    assert.match(sha, /^[a-f0-9]{40}$/);
  }
  if (config.rehearseUpgrade) assert.match(config.previousServerVersion, /^\d+\.\d+\.\d+$/);
  assert.match(config.githubRepository, /^[\w.-]+\/[\w.-]+$/);
  assert(['delivery', 'draft', 'publish'].includes(config.target), '选择 delivery、draft 或 publish');
  assert(typeof config.skipE2e === 'undefined' || typeof config.skipE2e === 'string' && config.skipE2e.trim(),
    '跳过端到端测试时请记录原因');
  assert(config.target !== 'publish' || !config.skipE2e, '正式发布需要完整端到端测试');
  assert(config.publicBuild === undefined || typeof config.publicBuild === 'boolean', 'publicBuild 必须为布尔值');
  if (config.publicBuild) {
    assert(config.target === 'delivery', '公开包使用 delivery，不写入内部管理端');
    assert(!Object.hasOwn(config, 'controlPlaneUrl'), '公开包由用户在登录时填写服务器地址');
    assert(!config.skipE2e, '公开包需要完整端到端测试');
  } else {
    const cp = new URL(config.controlPlaneUrl);
    assert(['http:', 'https:'].includes(cp.protocol) && cp.origin === config.controlPlaneUrl, '填写控制面的 HTTP(S) origin');
  }
  assert(config.target === 'delivery' || config.adminUrl, '草稿和发布需要 adminUrl');
  assert(config.target === 'delivery' || Object.hasOwn(config, 'expectedCurrent'), '草稿和发布需要 expectedCurrent');
  if (config.adminUrl) {
    const admin = new URL(config.adminUrl);
    assert(['http:', 'https:'].includes(admin.protocol) && admin.origin === config.adminUrl, '填写管理端的 HTTP(S) origin');
  }
  assert(path.isAbsolute(config.output), '请使用独立的绝对产物路径');
}

function preflight(config) {
  assert(process.platform === 'win32' && process.arch === 'x64', '请从 Windows x64 独立打包检出运行');
  assert.equal(git(['rev-parse', 'HEAD']), config.commit, '打包检出与候选提交不一致');
  assert.equal(git(['status', '--porcelain']), '', '先准备干净的独立打包检出');
  for (const base of [config.clientBase, config.serverBase, ...config.requiredCommits ?? []]) {
    git(['merge-base', '--is-ancestor', base, config.commit]);
  }
  command('bun', ['--version']);
  command('tar', ['--version']);
  assert.equal(command('gh', ['api', `repos/${config.githubRepository}/actions/workflows/${macWorkflow}`, '--jq', '.state']), 'active', 'macOS workflow 未启用');
  const runners = JSON.parse(glab(['projects/:id/runners?per_page=100']));
  assert(runners.some(runner => runner.online), 'GitLab 项目没有在线 runner');
}

async function run(config) {
  checkConfig(config);
  console.log(`预检 Beatrice ${config.version} / ${config.commit.slice(0, 10)}`);
  preflight(config);
  const out = config.output;
  const relative = path.relative(repo, out);
  assert(path.isAbsolute(relative) || relative.startsWith(`..${path.sep}`), '产物目录须位于独立检出之外');
  await fs.mkdir(out, { recursive: true });
  const lock = path.join(out, '.lock');
  const checkoutLock = path.resolve(repo, git(['rev-parse', '--git-path', 'beatrice-release.lock']));
  const locks = [];
  try {
    for (const file of [checkoutLock, lock]) {
      const handle = await fs.open(file, 'wx').catch(error => {
        if (error.code === 'EEXIST') throw new Error(`发版已锁定 ${file}。先确认旧进程已退出。`);
        throw error;
      });
      locks.push({ file, handle });
      await handle.writeFile(String(process.pid));
    }
    const stateFile = path.join(out, 'release-state.json');
    const { target, adminUrl, expectedCurrent, notifyPackages, ...buildConfig } = config;
    const canonical = Object.fromEntries(Object.entries(buildConfig).sort(([a], [b]) => a.localeCompare(b)));
    const fingerprint = createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
    assert(await exists(stateFile) || (await fs.readdir(out)).every(name => name === '.lock'), '新发版需要空的产物目录');
    const state = await exists(stateFile) ? await readJson(stateFile) : { id: randomUUID(), fingerprint, jobs: {} };
    assert.equal(state.fingerprint, fingerprint, '续跑须使用原发版输入');
    let pendingSave = Promise.resolve();
    const save = () => {
      const snapshot = JSON.stringify(state, null, 2) + '\n';
      const saved = pendingSave.then(async () => {
        const tmp = `${stateFile}.${randomUUID()}.tmp`;
        await fs.writeFile(tmp, snapshot);
        await fs.rename(tmp, stateFile);
      });
      pendingSave = saved.catch(() => {});
      return saved;
    };
    await save();
    await fs.mkdir(path.join(out, 'logs'), { recursive: true });
    const log = name => path.join(out, 'logs', name);
    const clientDir = platform => path.join(out, 'client', platform);
    const verify = platform => verifyClient(clientDir(platform), config, platform);

    if (!state.pipeline) {
      const ref = gitlabCandidate(config.commit);
      const variables = {
        BEATRICE_RELEASE_SHA: config.commit,
        BEATRICE_RELEASE_VERSION: config.version,
        BEATRICE_RELEASE_CP_URL: config.controlPlaneUrl ?? '',
        BEATRICE_PUBLIC_BUILD: config.publicBuild ? '1' : '0',
        BEATRICE_RELEASE_SKIP_E2E: config.skipE2e ? '1' : '0',
        BEATRICE_RELEASE_REQUIRE_WINDOWS: config.requireWindowsE2e ? '1' : '0',
        BEATRICE_RELEASE_RUN_ID: state.id,
        BEATRICE_RELEASE_SERVER_BASE: config.serverBase,
        BEATRICE_RELEASE_REHEARSE_UPGRADE: config.rehearseUpgrade ? '1' : '0',
        BEATRICE_RELEASE_PREVIOUS_SERVER_VERSION: config.previousServerVersion ?? '',
      };
      const requestFile = path.join(out, 'pipeline-request.json');
      await fs.writeFile(requestFile, JSON.stringify({
        ref, variables: Object.entries(variables).map(([key, value]) => ({ key, value })),
      }));
      console.log('启动 GitLab 发版流水线');
      const pipeline = JSON.parse(glab(['projects/:id/pipeline', '-X', 'POST', '--header', 'Content-Type: application/json', '--input', requestFile]));
      state.pipeline = pipeline.id;
      state.pipelineUrl = pipeline.web_url;
      await save();
      assert.equal(pipeline.sha, config.commit, 'GitLab 流水线检出的提交与候选不同');
    }
    console.log(`GitLab ${state.pipelineUrl}`);

    const jobs = () => JSON.parse(glab([`projects/:id/pipelines/${state.pipeline}/jobs?per_page=100`]));
    const terminal = job => ['success', 'failed', 'canceled', 'skipped', 'manual'].includes(job.status);
    const gitlabJob = async (name, retry) => {
      let job = jobs().find(item => item.name === name);
      for (let attempt = 0; !job && attempt < 10; attempt++) {
        await wait(3000);
        job = jobs().find(item => item.name === name);
      }
      assert(job, `GitLab 未创建 ${name}`);
      if (retry && ['failed', 'canceled'].includes(job.status)) {
        job = JSON.parse(glab([`projects/:id/jobs/${job.id}/retry`, '-X', 'POST']));
      }
      const deadline = Date.now() + 10 * 3600_000;
      while (!terminal(job) && Date.now() < deadline) {
        await wait(15_000);
        job = JSON.parse(glab([`projects/:id/jobs/${job.id}`]));
      }
      console.log(`${name} ${job.status}`);
      state.jobs[name] = { id: job.id, status: job.status, url: job.web_url };
      await save();
      assert.equal(job.status, 'success', `${name} ${job.status}。日志 ${job.web_url}`);
      return job;
    };
    await gitlabJob('release-preflight', true);
    const tests = ['release-client-tests', 'release-server-tests', ...config.skipE2e ? [] : ['release-e2e']];
    const testResults = await Promise.allSettled(tests.map(name => gitlabJob(name, true)));
    for (const name of tests) {
      const job = state.jobs[name];
      if (!job) continue;
      await download(`projects/:id/jobs/${job.id}/artifacts`, log(`${name}.zip`)).catch(error => {
        console.error(`${name} 报告下载失败：${error.message}`);
      });
    }
    const testFailures = testResults.filter(result => result.status === 'rejected');
    state.testSummary = JSON.parse(glab([`projects/:id/pipelines/${state.pipeline}/test_report_summary`]));
    await save();
    await fs.writeFile(path.join(out, 'release-tests.json'), JSON.stringify({
      commit: config.commit, skipE2e: config.skipE2e, suites: Object.fromEntries(tests.map(name => [name, state.jobs[name]])),
      junitSummary: state.testSummary,
    }, null, 2) + '\n');
    assert(!testFailures.length, testFailures.map(result => result.reason.message).join('\n'));

    async function buildWindows() {
      const platform = 'win32-x64';
      if (await verify(platform).then(() => true, () => false)) return;
      const env = {
        ...process.env, BEATRICE_BUILD_FLAVOR: 'awb', AWB_CONTROL_PLANE_URL: config.controlPlaneUrl ?? '',
        BEATRICE_PUBLIC_BUILD: config.publicBuild ? '1' : '0',
        CINDY_AUTH_REGION: 'cn', XDT_MIGRATION_BASE_REF: 'HEAD', XDT_DESKTOP_LOW_MEMORY_BUILD: '1',
      };
      const cwd = path.join(repo, 'client');
      await logged('bun', ['run', 'install:deps'], log('windows.log'), { cwd, env });
      await logged('bun', ['run', 'release:package', '--', '--region', 'cn', '--version', config.version, '--no-sign'],
        log('windows.log'), { cwd, env });
      const source = path.join(cwd, 'release', config.version, 'client', platform);
      await verifyClient(source, config, platform);
      await fs.cp(source, clientDir(platform), { recursive: true });
      await verify(platform);
    }

    async function buildMac() {
      const platform = 'darwin-arm64';
      if (await verify(platform).then(() => true, () => false)) return;
      const ref = `release-candidates/${config.commit}`;
      const gh = args => command('gh', [...args, '-R', config.githubRepository]);
      let run = state.mac;
      if (!run || run.conclusion && run.conclusion !== 'success') {
        if (run) {
          gh(['run', 'rerun', String(run.databaseId)]);
          run = { databaseId: run.databaseId };
        } else {
          git(['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential', 'push',
            `https://github.com/${config.githubRepository}.git`, `${config.commit}:refs/heads/${ref}`]);
          const findRun = () => JSON.parse(gh(['run', 'list', '--workflow', macWorkflow, '--branch', ref,
            '--commit', config.commit, '--limit', '30', '--json', 'databaseId,displayTitle,url,conclusion']))
            .find(item => item.displayTitle === state.id);
          run = findRun();
          if (!run) {
            gh(['workflow', 'run', macWorkflow, '--ref', ref, '-f', `version=${config.version}`,
              '-f', `release_id=${state.id}`, '-f', `expected_sha=${config.commit}`,
              '-f', `control_plane_url=${config.controlPlaneUrl ?? ''}`, '-f', `public_build=${Boolean(config.publicBuild)}`,
              '-f', `live_activity=${Boolean(config.liveActivity)}`,
              '-f', `skip_update_e2e=${Boolean(config.skipE2e)}`]);
            for (let attempt = 0; !run && attempt < 18; attempt++) {
              await wait(5000);
              run = findRun();
            }
          }
        }
        assert(run, 'GitHub Actions 未返回候选构建记录');
        state.mac = run;
        await save();
      }
      try {
        await logged('gh', ['run', 'watch', String(run.databaseId), '-R', config.githubRepository,
          '--interval', '30', '--exit-status'], log('macos.log'), { env: { ...process.env, NO_COLOR: '1' } });
      } finally {
        state.mac = JSON.parse(gh(['run', 'view', String(run.databaseId), '--json', 'databaseId,url,conclusion']));
        await save();
      }
      console.log(`macOS ${state.mac.url}`);
      const staging = await fs.mkdtemp(path.join(os.tmpdir(), 'beatrice-mac-'));
      try {
        await logged('gh', ['run', 'download', String(run.databaseId), '-R', config.githubRepository,
          '-n', `beatrice-${config.version}-macos-arm64`, '-D', staging], log('macos.log'));
        await verifyClient(staging, config, platform);
        await fs.cp(staging, clientDir(platform), { recursive: true });
      } finally {
        await fs.rm(staging, { recursive: true, force: true });
      }
    }

    async function collect(target) {
      const directory = target === 'server' ? path.join(out, target) : clientDir(target);
      const verifier = () => target === 'server' ? verifyServer(directory, config) : verify(target);
      if (await verifier().then(() => true, () => false)) return;
      const job = await gitlabJob(target === 'server' ? 'release-server' : 'release-linux', true);
      await fs.mkdir(directory, { recursive: true });
      for (const name of targets[target](config.version)) {
        await download(`projects/:id/packages/generic/beatrice-release/${job.id}/${name}`, path.join(directory, name));
      }
      await verifier();
    }

    const results = await Promise.allSettled([buildWindows(), buildMac(), collect('linux-x64'), collect('server')]);
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason.message);
    assert(!errors.length, errors.join('\n'));
    const report = await delivery(out, config, state, repo);
    console.log(`交付校验通过 ${path.join(out, 'release-report.json')}`);
    if (notifyPackages) {
      state.notified ??= [];
      for (const platform of ['win32-x64', 'linux-x64', 'darwin-arm64', 'server']) {
        if (state.notified.includes(platform)) continue;
        const server = platform === 'server';
        const files = report.files.filter(file => file.platform === platform)
          .map(({ name, size, sha256 }) => ({ name, size, sha256 }));
        await packageReady(server ? path.join(out, 'server') : clientDir(platform), {
          component: server ? 'server' : 'client', platform: server ? undefined : platform,
          version: config.version, commit: config.commit, packagingCommit: server ? config.commit : undefined, files,
        });
        state.notified.push(platform);
        await save();
      }
    }
    if (config.target !== 'delivery') await updateRelease(config, out);
  } finally {
    for (const { file, handle } of locks.reverse()) {
      await handle.close();
      await fs.unlink(file);
    }
  }
}

if (process.argv[2] && process.argv.length === 3) {
  try {
    await run(await readJson(path.resolve(process.argv[2])));
  } catch (error) {
    console.error(`发版中止：${error.message}`);
    process.exitCode = 1;
  }
} else {
  console.error('用法：node scripts/release/run.mjs <发版配置.json>');
  process.exitCode = 2;
}

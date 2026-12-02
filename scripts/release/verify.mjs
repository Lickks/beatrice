import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';

const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));

export async function hashFile(file, expectedSize) {
  const stat = await fs.lstat(file);
  assert(stat.isFile() && stat.size > 0 && (expectedSize === undefined || stat.size === expectedSize),
    `产物类型或大小不符 ${file}`);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function verifyClient(directory, { version, commit, publicBuild }, platform) {
  const expected = {
    'linux-x64': { installer: `beatrice-${version}-amd64.deb`, archive: `beatrice-${version}-linux-x64.tar.gz` },
    'win32-x64': { installer: `beatrice-${version}-Setup.exe`, hotfix: `beatrice-${version}-hotfix.zip` },
    'darwin-arm64': { installer: `beatrice-${version}-macos-arm64.app.zip`, hotfix: `beatrice-${version}-arm64-hotfix.zip` },
  }[platform];
  const info = await readJson(path.join(directory, 'build-info.json'));
  assert.equal(info.product, 'beatrice-desktop');
  assert.equal(info.publicBuild === true, publicBuild === true, '产物与公开发行配置不一致');
  assert.equal(info.commitSha, commit);
  assert.equal(info.version, version);
  assert.equal(info.platformKey, platform);
  assert.equal(info.region, 'cn');
  assert.equal(info.files.length, Object.keys(expected).length);
  const roles = new Set();
  for (const file of info.files) {
    assert(!roles.has(file.role), `重复的平台产物 ${file.role}`);
    roles.add(file.role);
    assert.equal(file.name, expected[file.role]);
    assert(Number.isSafeInteger(file.size) && file.size > 0, `产物缺少有效大小 ${file.name}`);
    assert.match(file.sha256, /^[a-f0-9]{64}$/);
    assert.equal(await hashFile(path.join(directory, file.name), file.size), file.sha256, `校验和不符 ${file.name}`);
  }
  return info;
}

export async function verifyServer(directory, { version, commit }) {
  const manifest = await readJson(path.join(directory, 'manifest.json'));
  assert.equal(manifest.version, version);
  assert.equal(manifest.commit, commit);
  assert.equal(manifest.packaging_commit, commit);
  assert.equal(manifest.dirty, false);
  assert.deepEqual(manifest.images.map(image => image.tag).sort(),
    [`beatrice-control-plane:${version}`, `beatrice-execution-node:${version}`]);
  const name = `beatrice-release-${version}.tar.gz`;
  const file = path.join(directory, name);
  const sha256 = (await fs.readFile(`${file}.sha256`, 'utf8')).trim();
  assert.match(sha256, /^[a-f0-9]{64}$/);
  assert.equal(await hashFile(file), sha256, `校验和不符 ${name}`);
  return { manifest, name, sha256, size: (await fs.stat(file)).size };
}

export async function delivery(directory, config, state, repo) {
  const files = [];
  for (const platform of ['win32-x64', 'linux-x64', 'darwin-arm64']) {
    const source = `client/${platform}`;
    const info = await verifyClient(path.join(directory, source), config, platform);
    files.push(...info.files.map(file => ({ ...file, platform, path: `${source}/${file.name}` })));
  }
  const server = await verifyServer(path.join(directory, 'server'), config);
  files.push({ platform: 'server', role: 'offline', name: server.name, path: `server/${server.name}`,
    sha256: server.sha256, size: server.size });
  const notice = `发版公告-${config.version}.json`;
  try {
    await fs.copyFile(path.join(repo, 'docs', 'release', notice), path.join(directory, notice));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const report = { version: config.version, commit: config.commit,
    baselines: { client: config.clientBase, server: config.serverBase },
    e2e: config.skipE2e ? { status: 'not_run', reason: config.skipE2e } : state.jobs['release-e2e'],
    tests: Object.fromEntries(Object.entries(state.jobs).filter(([name]) => name.endsWith('-tests'))),
    testSummary: state.testSummary, mac: state.mac, pipeline: state.pipelineUrl, files };
  await fs.writeFile(path.join(directory, 'release-report.json'), JSON.stringify(report, null, 2) + '\n');
  await fs.writeFile(path.join(directory, 'SHA256SUMS'), files.map(file => `${file.sha256}  ${file.path}`).join('\n') + '\n');
  const result = spawnSync('git', ['diff', '--name-status', `${config.serverBase}..${config.commit}`, '--',
    'deploy/production/sql', 'docs/ops'], { cwd: repo, encoding: 'utf8' });
  assert.equal(result.status, 0, '读取升级文件变更失败');
  const changelog = [
    `## ${config.version}`, '',
    `- 候选提交 \`${config.commit}\`。客户端基线 \`${config.clientBase}\`，服务端基线 \`${config.serverBase}\`。`,
    `- 测试流水线 ${state.pipelineUrl}。`,
    ...Object.entries(report.tests).map(([name, job]) => `- ${name} ${job.status}，详情见 ${job.url}。`),
    `- 端到端 ${report.e2e.status}${config.skipE2e ? `（${config.skipE2e}）` : `，详情见 ${report.e2e.url}`}。`,
    ...files.map(file => `- \`${file.path}\`（${file.size} 字节）SHA256 \`${file.sha256}\`。`),
  ];
  if (result.stdout.trim()) changelog.push('', '部署文件变更', '', '~~~text', result.stdout.trimEnd(), '~~~');
  await fs.writeFile(path.join(directory, 'CHANGELOG.generated.md'), changelog.join('\n') + '\n');
  return report;
}

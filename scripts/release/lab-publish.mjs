import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { updateRelease } from './publish.mjs';

const [out, version, commit] = process.argv.slice(2);
assert.match(version, /^\d+\.\d+\.\d+$/);
assert.match(commit, /^[a-f0-9]{40}$/);
// 空 ZIP 用于检验发布 API、对象存储和 Range 下载。成品安装由各平台冒烟负责。
const zip = Buffer.from('504b0506000000000000000000000000000000000000', 'hex');
const sha256 = createHash('sha256').update(zip).digest('hex');
const filesByPlatform = {
  'win32-x64': [`beatrice-${version}-Setup.exe`, `beatrice-${version}-hotfix.zip`],
  'darwin-arm64': [`beatrice-${version}-macos-arm64.app.zip`, `beatrice-${version}-arm64-hotfix.zip`],
};
for (const [platform, [installer, hotfix]] of Object.entries(filesByPlatform)) {
  const directory = path.join(out, 'client', platform);
  await fs.mkdir(directory, { recursive: true });
  const files = [{ name: installer, role: 'installer' }, { name: hotfix, role: 'hotfix' }]
    .map(file => ({ ...file, size: zip.length, sha256 }));
  for (const file of files) await fs.writeFile(path.join(directory, file.name), zip);
  await fs.writeFile(path.join(directory, 'build-info.json'), JSON.stringify({
    product: 'beatrice-desktop', platformKey: platform, version, commitSha: commit, region: 'cn', files,
  }));
}
await fs.writeFile(path.join(out, `发版公告-${version}.json`), JSON.stringify({
  contentByLocale: {
    'zh-CN': { topics: [{ id: 'release-rehearsal', category: 'fix', title: '发版演练' }] },
    en: { topics: [{ id: 'release-rehearsal', category: 'fix', title: 'Release rehearsal' }] },
  },
}));
const config = { version, commit, adminUrl: 'http://cp:8788', expectedCurrent: null };
await updateRelease({ ...config, target: 'draft' }, out);
await updateRelease({ ...config, target: 'publish' }, out);
console.log('隔离控制面已验证草稿、双平台发布清单、公告和热更新 Range 下载');

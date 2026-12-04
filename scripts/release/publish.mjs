import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { verifyClient } from './verify.mjs';

export async function updateRelease(config, directory) {
  const token = process.env.BEATRICE_RELEASE_ADMIN_TOKEN;
  assert(token, '请在发版机配置 BEATRICE_RELEASE_ADMIN_TOKEN');
  const { version, adminUrl, target } = config;
  const notice = JSON.parse(await readFile(path.join(directory, `发版公告-${version}.json`), 'utf8'));
  for (const locale of ['zh-CN', 'en']) {
    assert(notice.contentByLocale[locale]?.topics?.some(topic => topic.title?.trim()), `公告缺少 ${locale} 主题`);
  }
  async function responseJson(route, options = {}, authorized = true) {
    const response = await fetch(new URL(route, adminUrl), {
      redirect: 'error', signal: AbortSignal.timeout(600_000), ...options,
      headers: { ...options.headers, ...authorized && { Authorization: `Bearer ${token}` } },
    });
    const body = await response.json();
    if (!response.ok || body.error) throw new Error(`${route} 失败 ${response.status} ${body.detail?.code ?? body.code ?? ''}`);
    return body.result ?? body;
  }
  const rpc = (method, params = {}) => responseJson('/rpc', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method, params }),
  });

  const listing = await rpc('admin_client_release_list');
  const previous = listing.items.find(item => item.version === version);
  assert(listing.current_version === config.expectedCurrent || listing.current_version === version,
    `线上当前版本为 ${listing.current_version}，与发版输入不符`);
  const comparison = (a, b) => a.split('.').map(BigInt).reduce((order, n, index) => {
    const other = BigInt(b.split('.')[index]);
    return order || (n > other ? 1 : n < other ? -1 : 0);
  }, 0);
  assert(!listing.current_version || comparison(version, listing.current_version) >= 0, '版本必须递增');
  const assets = {};
  for (const platform of ['win32-x64', 'darwin-arm64']) {
    const source = path.join(directory, 'client', platform);
    const info = await verifyClient(source, config, platform);
    const file = info.files.find(file => file.role === 'hotfix');
    const existing = previous?.assets?.[platform];
    if (existing) {
      assert.equal(existing.sha256, file.sha256, `管理端已有不同的 ${platform} 产物`);
      assert.equal(existing.size, file.size, `管理端已有不同大小的 ${platform} 产物`);
      assets[platform] = existing;
      continue;
    }
    assert(previous?.status !== 'published', '已发布版本缺少对应平台，请使用新版本号');
    const query = new URLSearchParams({ version, platform });
    const uploaded = await responseJson(`/admin/client-releases/assets?${query}`, {
      method: 'POST', duplex: 'half', body: createReadStream(path.join(source, file.name)),
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(file.size),
        'X-Filename': encodeURIComponent(file.name) },
    });
    assert.equal(uploaded.sha256, file.sha256, `上传校验和不符 ${platform}`);
    assert.equal(uploaded.size, file.size, `上传大小不符 ${platform}`);
    assets[platform] = uploaded;
  }
  if (previous?.status !== 'published') {
    await rpc('admin_client_release_save', { version, assets, contentByLocale: notice.contentByLocale });
    console.log(`管理端草稿 ${version} 已保存`);
    if (target === 'draft') return;
    assert.equal(process.env.BEATRICE_RELEASE_APPROVED, version, '先确认生产发布，并将批准版本写入 BEATRICE_RELEASE_APPROVED');
    const refreshed = await rpc('admin_client_release_list');
    assert.equal(refreshed.current_version, config.expectedCurrent, '准备期间已发布版本发生变化');
    await rpc('admin_client_release_publish', { version });
  }
  const verification = {};
  for (const [platform, asset] of Object.entries(assets)) {
    const { app } = await responseJson(`/client-updates/manifest-${platform}.json`, {}, false);
    assert.equal(app.version, version);
    if (app.hotfix) {
      assert.equal(app.hotfix.sha256, asset.sha256);
      assert.equal(app.hotfix.size, asset.size);
      assert.equal(app.hotfix.file, asset.file);
      if (app.hotfix.sharedDirectory === undefined) {
        const response = await fetch(new URL(`/client-updates/${app.hotfix.file}`, adminUrl), {
          redirect: 'error', headers: { Range: 'bytes=0-0' }, signal: AbortSignal.timeout(30_000),
        });
        await response.body?.cancel();
        assert.equal(response.status, 206, `下载探测失败 ${platform}`);
      } else {
        assert(app.hotfix.sharedDirectory, `热更新清单缺少共享盘目录 ${platform}`);
      }
    } else {
      assert(app.sharedInstallPath, `热更新清单缺少下载地址 ${platform}`);
    }
    const publicNotice = await responseJson(`/client-updates/${app.releaseNotes}`, {}, false);
    assert.equal(publicNotice.version, version);
    verification[platform] = {
      sha256: asset.sha256,
      sharedDirectory: app.hotfix?.sharedDirectory,
      sharedInstallPath: app.sharedInstallPath,
    };
  }
  await writeFile(path.join(directory, 'publish-report.json'), JSON.stringify({ version, verification }, null, 2) + '\n');
  console.log(`管理端发布验证通过 ${version}`);
}

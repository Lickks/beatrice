import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { updateRelease } from './publish.mjs';

test('草稿和发布只上传一次，发布后核对双平台清单、公告和下载', async t => {
  const out = await fs.mkdtemp(path.join(os.tmpdir(), 'beatrice-publish-test-'));
  t.after(() => fs.rm(out, { force: true, recursive: true }));
  const version = '2.2.0';
  const commit = 'a'.repeat(40);
  const body = Buffer.from('fixture zip');
  const sha256 = createHash('sha256').update(body).digest('hex');
  for (const [platform, installer, hotfix] of [
    ['win32-x64', 'beatrice-2.2.0-Setup.exe', 'beatrice-2.2.0-hotfix.zip'],
    ['darwin-arm64', 'beatrice-2.2.0-macos-arm64.app.zip', 'beatrice-2.2.0-arm64-hotfix.zip'],
  ]) {
    const dir = path.join(out, 'client', platform);
    await fs.mkdir(dir, { recursive: true });
    await Promise.all([installer, hotfix].map(name => fs.writeFile(path.join(dir, name), body)));
    const files = [{ role: 'installer', name: installer }, { role: 'hotfix', name: hotfix }]
      .map(file => ({ ...file, sha256, size: body.length }));
    await fs.writeFile(path.join(dir, 'build-info.json'), JSON.stringify({
      version, product: 'beatrice-desktop', platformKey: platform, region: 'cn', commitSha: commit, files,
    }));
  }
  const topics = [{ title: 'Example' }];
  await fs.writeFile(path.join(out, `发版公告-${version}.json`), JSON.stringify({
    contentByLocale: { 'zh-CN': { topics }, en: { topics } },
  }));

  let release;
  let current = '2.1.0';
  let uploads = 0;
  let publishes = 0;
  let ranges = 0;
  let notices = 0;
  let sharedDirectory;
  const server = createServer(async (req, res) => {
    const info = new URL(req.url, 'http://localhost');
    const reply = json => res.end(JSON.stringify(json));
    try {
      if (info.pathname === '/rpc') {
        assert.equal(req.headers.authorization, 'Bearer test-admin');
        let text = '';
        for await (const chunk of req) text += chunk;
        const { method, params } = JSON.parse(text);
        if (method === 'admin_client_release_list') return reply({ result: { current_version: current, items: release ? [release] : [] } });
        if (method === 'admin_client_release_save') {
          release = { ...params, status: 'draft' };
          return reply({ result: release });
        }
        assert.equal(method, 'admin_client_release_publish');
        assert.equal(params.version, version);
        current = version;
        release.status = 'published';
        publishes++;
        return reply({ result: release });
      }
      if (info.pathname === '/admin/client-releases/assets') {
        assert.equal(req.headers.authorization, 'Bearer test-admin');
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        assert.deepEqual(Buffer.concat(chunks), body);
        assert.equal(Number(req.headers['content-length']), body.length);
        const platform = info.searchParams.get('platform');
        const file = `files/${platform}/${version}/${req.headers['x-filename']}`;
        uploads++;
        return reply({ result: { platform, file, sha256, size: body.length } });
      }
      assert.equal(req.headers.authorization, undefined);
      assert.equal(current, version);
      if (info.pathname.endsWith('.zip')) {
        assert.equal(req.headers.range, 'bytes=0-0');
        ranges++;
        res.statusCode = 206;
        return res.end(body.subarray(0, 1));
      }
      if (info.pathname.includes('/notice/')) {
        notices++;
        return reply({ version });
      }
      const platform = info.pathname.match(/manifest-(.+)\.json$/)[1];
      const hotfix = { ...release.assets[platform], sharedDirectory };
      return reply({ app: { version, hotfix, releaseNotes: `notice/${platform}/${version}.json` } });
    } catch (error) {
      res.statusCode = 500;
      return reply({ error: error.message });
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const config = { version, commit, adminUrl: `http://127.0.0.1:${server.address().port}`, expectedCurrent: current };
  const saved = Object.fromEntries(['BEATRICE_RELEASE_ADMIN_TOKEN', 'BEATRICE_RELEASE_APPROVED']
    .map(key => [key, process.env[key]]));
  process.env.BEATRICE_RELEASE_ADMIN_TOKEN = 'test-admin';
  process.env.BEATRICE_RELEASE_APPROVED = version;
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  await updateRelease({ ...config, target: 'draft' }, out);
  assert.equal(release.status, 'draft');
  assert.equal(uploads, 2);
  await updateRelease({ ...config, target: 'publish' }, out);
  sharedDirectory = '/Volumes/client-updates';
  await updateRelease({ ...config, target: 'publish' }, out);
  assert.equal(uploads, 2);
  assert.equal(publishes, 1);
  assert.equal(ranges, 2);
  const report = JSON.parse(await fs.readFile(path.join(out, 'publish-report.json'), 'utf8'));
  assert.equal(report.verification['darwin-arm64'].sharedDirectory, sharedDirectory);
  assert.equal(notices, 4);
});

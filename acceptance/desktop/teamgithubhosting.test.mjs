// D-2813: 真实 Electron 的代码托管入口使用当前任务 lab 控制面。
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, seen, test, USER } from './desktop.mjs';

let page;
let auth;
let path;

async function api(method, target, body) {
  const response = await fetch(CP_URL + target, {
    method,
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json();
  assert.ok(response.ok, `${method} ${target} → ${response.status} ${result.code ?? ''}`);
  return result.result;
}

before(async () => { ({ page } = await app()); });
after(async () => {
  try {
    if (page) await go(page, '#/cc-agent');
    if (path) await api('DELETE', path);
  } finally {
    await detach();
  }
});

test(acc.case('D-2813', 'GitHub 仓库连接始终可自助使用，App 授权按部署配置显示'), async () => {
  auth = (await api('POST', '/auth/login', { username: USER, password: PASSWORD })).node_token;
  const slug = accName('github-hosting');
  const space = await api('POST', '/team/v1/spaces', { name: slug, slug });
  path = `/team/v1/spaces/${space.id}`;
  const config = await api('GET', path + '/github');
  const rendererConfig = await page.evaluate((route) =>
    window.electronAPI.team.request('GET', route), '/team/v1' + path + '/github');
  assert.equal(rendererConfig.configured, config.configured, '桌面与测试准备应连接同一控制面');
  await go(page, `#/settings?space=${space.id}&team=code`);
  const row = page.getByTestId('github-hosting');
  try {
    await seen(row, '设置页面缺少 GitHub 托管入口', 25_000);
  } catch (error) {
    const hash = await page.evaluate(() => location.hash);
    throw new Error(`${error.message}（当前页面 ${hash}）`, { cause: error });
  }
  const connect = row.getByRole('button', { name: '连接 GitHub', exact: true });
  assert.equal(await connect.isEnabled(), true);
  assert.equal(await row.getByRole('button', { name: '通过 GitHub App 连接', exact: true }).count(),
    config.configured ? 1 : 0);
  await connect.click();
  await seen(page.getByRole('textbox', { name: '仓库地址' }), '缺少仓库地址输入框');
  await seen(page.getByLabel('GitHub 访问令牌'), '缺少 GitHub 令牌输入框');
  await seen(page.getByText('自托管 GitLab', { exact: true }), '缺少 GitLab 托管入口');
  if (process.env.ACC_EVIDENCE_DIR) {
    await mkdir(process.env.ACC_EVIDENCE_DIR, { recursive: true });
    await row.locator('..').screenshot({ path: join(process.env.ACC_EVIDENCE_DIR, 'ITKA-45-GitHub-hosting.png') });
  }
});

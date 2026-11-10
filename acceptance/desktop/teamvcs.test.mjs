// 任务侧栏 Pull requests 区粘贴未镜像的 MR 链接。
// D-2260 连上公司 GitLab 后的连接行：设新建仓库的组、「…」里重新生成 Webhook 与断开。
// 团队空间、任务经控制面对外接口准备，团队空间收尾经接口删掉（连同其中的任务）。
// MR 行的渲染由 W-74 / W-75 与组件单测覆盖；D-2260 连公司 GitLab（要本机环境变量 ACC_GITLAB_TOKEN）。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, GITLAB_GROUP, GITLAB_URL, gitlabToken, go, PASSWORD, press, seen, test, USER } from './desktop.mjs';

let page;
const cleanups = [];

async function api(method, path, { token, body } = {}) {
  const res = await fetch(`${CP_URL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error(`${method} ${path} 失败: ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
  return json.result;
}

before(async () => {
  ({ page } = await app());
});
after(async () => {
  const errors = [];
  for (const fn of cleanups.reverse()) {
    try { await fn(); } catch (error) { errors.push(error); }
  }
  try {
    if (page) await go(page, '#/cc-agent');
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾失败');
});

test(acc.case('D-2260', '设置·代码：连上 GitLab 的那一行写着新建仓库放在哪；点「设置」填组，查不到有原因、填对后行里显示组；「…」里重新生成 Webhook 弹出新密钥、断开后这一行没了'), async () => {
  const token = String((await api('POST', '/auth/login', { body: { username: USER, password: PASSWORD } })).node_token);
  const name = accName('team');
  const space = await api('POST', `/team/v1/spaces`, { token, body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`, { token }));
  const conn = await api('POST', `/team/v1/spaces/${space.id}/vcs/connections`, { token, body: { instance_url: GITLAB_URL, access_token: gitlabToken() } });

  await go(page, `#/settings?space=${space.id}&team=code`);
  const row = page.getByTestId('vcs-connection');
  await seen(row.getByText(`GitLab · ${conn.instance_url}`, { exact: true }), '连接行没写 GitLab 地址');
  await seen(row.getByText('已连接', { exact: true }), '连接行没有「已连接」');
  await seen(row.getByText('未设置，项目里还不能「在 GitLab 上新建」', { exact: true }), '没设组时连接行没有提醒');
  assert.equal(await page.getByLabel('实例地址', { exact: true }).count(), 0, '页面上还摊着连接表单');

  await press(row.getByRole('button', { name: '设置', exact: true }));
  const groupDialog = page.getByRole('dialog', { name: '新建仓库放在哪个组' });
  const path = groupDialog.getByLabel('组路径', { exact: true });
  await path.fill('acc-no-such-group-2260');
  await press(groupDialog.getByRole('button', { name: '保存', exact: true }));
  await seen(groupDialog.getByText('GitLab 上找不到这个组，或连接的账号看不到它。', { exact: true }), '填了不存在的组没有原因');
  await path.fill(GITLAB_GROUP);
  await press(groupDialog.getByRole('button', { name: '保存', exact: true }));
  await groupDialog.waitFor({ state: 'hidden' });
  await seen(row.getByTestId('vcs-repo-group').getByText(GITLAB_GROUP, { exact: true }), '保存后连接行没显示组');
  assert.equal((await api('GET', `/team/v1/spaces/${space.id}/vcs/connections`, { token }))[0].repo_namespace, GITLAB_GROUP);

  const menu = row.getByRole('button', { name: `${conn.instance_url} 的操作`, exact: true });
  await press(menu);
  for (const item of ['设置新建仓库的组', '复制 Webhook 地址', '重新生成 Webhook', '断开']) {
    await seen(page.getByRole('menuitem', { name: item, exact: true }), `「…」里没有「${item}」`);
  }
  await press(page.getByRole('menuitem', { name: '重新生成 Webhook', exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '重新生成 Webhook', exact: true }));
  const reveal = page.getByRole('dialog', { name: '在 GitLab 中完成设置' });
  await seen(reveal.getByTestId('vcs-webhookSecret'), '重新生成后没弹出新密钥');
  assert.ok((await reveal.getByTestId('vcs-webhookSecret').textContent()).trim().length > 10, '弹窗里的密钥是空的');
  await press(reveal.getByRole('button', { name: '我已保存', exact: true }));
  await reveal.waitFor({ state: 'hidden' });

  await press(menu);
  await press(page.getByRole('menuitem', { name: '断开', exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '断开', exact: true }));
  await row.waitFor({ state: 'detached' });
  await seen(page.getByRole('button', { name: '连接', exact: true }), '断开后没回到「连接」');
  assert.equal((await api('GET', `/team/v1/spaces/${space.id}/vcs/connections`, { token })).length, 0, '断开后连接还在');
});

// Team · GitLab 集成：D-238 设置·代码的合并后状态与自动关联开关；任务侧栏 Pull requests 区粘贴未镜像的 MR 链接；
// D-390 连不上 GitLab 时的中文原因与详情、未连接提示；D-1060 设置·代码的「MR 侧栏」「Co-authored-by」开关。
// 团队空间、任务经控制面对外接口准备，团队空间收尾经接口删掉（连同其中的任务）。
// 不连真实 GitLab：本机起不了 lab 控制面够得着的假 GitLab，MR 行的渲染由 W-74 / W-75 与组件单测覆盖。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, test, USER } from './desktop.mjs';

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

test(acc.case('D-238', '设置·代码：合并后状态与自动关联开关；侧栏粘贴未镜像的 MR 链接给出提示'), async () => {
  const token = String((await api('POST', '/auth/login', { body: { username: USER, password: PASSWORD } })).node_token);
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`, { token }));

  const openCode = async () => {
    await go(page, `#/settings?space=${space.id}&team=code`);
    await page.getByRole('heading', { name: '代码托管', exact: true }).waitFor();
  };
  await openCode();
  const merge = page.getByRole('combobox', { name: 'MR 合并后，任务状态改为', exact: true });
  assert.equal(await merge.getAttribute('data-value'), 'done', '合并后状态默认不是 Done');
  await press(merge);
  await press(page.locator('[role="option"][data-value="in_review"]'));
  const autoLink = page.getByRole('switch', { name: '自动关联 MR', exact: true });
  await page.locator('button:enabled[role="combobox"][aria-label="MR 合并后，任务状态改为"]').waitFor();
  await press(autoLink);
  await page.locator('[role="switch"][aria-checked="false"][aria-label="自动关联 MR"]').waitFor();

  await openCode();
  assert.equal(await merge.getAttribute('data-value'), 'in_review', '刷新后合并后状态没保持 In Review');
  assert.equal(await autoLink.getAttribute('aria-checked'), 'false', '刷新后自动关联不是关的');
  const saved = await api('GET', `/team/v1/spaces/${space.id}`, { token });
  assert.equal(saved.settings.pr_merge_status, 'in_review');
  assert.equal(saved.settings.vcs_auto_link, false);

  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token, body: { title: 'acc-mr' } });
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  const section = page.getByRole('region', { name: '合并请求', exact: true });
  await section.getByText('还没有关联的合并请求。', { exact: true }).waitFor();
  await press(section.getByRole('button', { name: '关联 MR', exact: true }));
  await page.getByPlaceholder('粘贴 GitLab MR 链接').fill('http://gitlab.acc/acc/app/-/merge_requests/1');
  await press(page.getByRole('button', { name: '关联', exact: true }));
  const alert = page.getByRole('alert').filter({ hasText: 'Beatrice 还没有收到这个 MR' });
  await alert.waitFor();
  await seen(alert, '粘贴未镜像的 MR 链接没有提示');
});

test(acc.case('D-390', '设置·代码：GitLab 连不上时在实例地址下面写中文原因、原文收进详情；没连 GitLab 时自动关联旁有提示'), async () => {
  const token = String((await api('POST', '/auth/login', { body: { username: USER, password: PASSWORD } })).node_token);
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`, { token }));

  await go(page, `#/settings?space=${space.id}&team=code`);
  await page.getByRole('heading', { name: '代码托管', exact: true }).waitFor();
  await seen(page.getByText('未连接 GitLab，连上后生效', { exact: true }), '没连 GitLab 时「自动关联 MR」旁没有提示');
  const url = page.getByLabel('实例地址', { exact: true });
  await url.fill('https://acc-ux.invalid');
  await page.getByLabel('访问令牌', { exact: true }).fill('acc-token');
  await press(page.getByRole('button', { name: '连接', exact: true }));
  const reason = page.getByText('连不上 https://acc-ux.invalid：域名解析失败，检查地址是否正确', { exact: true });
  await seen(reason, '连不上时实例地址下面没有中文原因');
  const describedBy = String(await url.getAttribute('aria-describedby'));
  assert.ok(describedBy.split(' ').includes(String(await reason.getAttribute('id'))), '中文原因没有挂在实例地址输入框上');
  const raw = page.getByText(/cannot reach GitLab/);
  assert.equal(await raw.isVisible(), false, '英文原文没收起来，直接露在页面上');
  await press(page.getByText('详情', { exact: true }));
  await seen(raw, '点「详情」看不到服务端原文');
  assert.equal(await page.getByRole('button', { name: '断开' }).count(), 0, '连不上却建出了连接');
});

test(acc.case('D-1060', '设置·代码：「MR 侧栏」「Co-authored-by」缺省开；关掉 MR 侧栏 → 任务详情不再有「合并请求」区，刷新后开关仍是关的'), async () => {
  const token = String((await api('POST', '/auth/login', { body: { username: USER, password: PASSWORD } })).node_token);
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`, { token }));
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token, body: { title: 'acc-sidebar' } });

  const openCode = async () => {
    await go(page, `#/settings?space=${space.id}&team=code`);
    await page.getByRole('heading', { name: '代码托管', exact: true }).waitFor();
  };
  await openCode();
  const sidebar = page.getByRole('switch', { name: 'MR 侧栏', exact: true });
  const coAuthor = page.getByRole('switch', { name: 'Co-authored-by', exact: true });
  assert.equal(await sidebar.getAttribute('aria-checked'), 'true', 'MR 侧栏缺省不是开的');
  assert.equal(await coAuthor.getAttribute('aria-checked'), 'true', 'Co-authored-by 缺省不是开的');

  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('region', { name: '合并请求', exact: true }).waitFor();

  await openCode();
  await press(sidebar);
  await page.locator('[role="switch"][aria-checked="false"][aria-label="MR 侧栏"]').waitFor();
  await press(coAuthor);
  await page.locator('[role="switch"][aria-checked="false"][aria-label="Co-authored-by"]').waitFor();
  await openCode();
  assert.equal(await sidebar.getAttribute('aria-checked'), 'false', '刷新后 MR 侧栏不是关的');
  assert.equal(await coAuthor.getAttribute('aria-checked'), 'false', '刷新后 Co-authored-by 不是关的');
  const saved = await api('GET', `/team/v1/spaces/${space.id}`, { token });
  assert.equal(saved.settings.vcs_pr_sidebar, false);
  assert.equal(saved.settings.vcs_co_author, false);

  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByText('acc-sidebar').first().waitFor();
  await page.waitForTimeout(1500);
  assert.equal(await page.getByRole('region', { name: '合并请求', exact: true }).count(), 0, '关了 MR 侧栏，任务详情里还有「合并请求」区');
});

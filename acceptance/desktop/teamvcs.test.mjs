// Team · GitLab 集成：D-238 设置·代码的合并后状态与自动关联开关；任务侧栏 Pull requests 区粘贴未镜像的 MR 链接。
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
    await go(page, `#/team/${space.id}/settings?tab=code`);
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

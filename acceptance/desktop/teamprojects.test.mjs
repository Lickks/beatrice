// D-303 工作流下拉只有一个 Default（中文界面叫「默认工作流」）。
// D-325 看板空列默认展开、「显示」里可折叠成竖条；D-326 空项目「待办」列引导新建第一条任务。
// D-338 新建项目时填好的资源不点「完成」也随「创建」提交，Git 地址格式不对时「创建」按不了；
// 团队空间、数字员工经控制面 /team/v1 对外接口准备，收尾整个删掉（项目、资源、上传的文件随之删除）。
import assert from 'node:assert/strict';
import path from 'node:path';

import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, press, test, USER } from './desktop.mjs';

let page;
let me;
let space;
const cleanups = [];

async function api(method, apiPath, { token = me?.token, body } = {}) {
  const res = await fetch(`${CP_URL}${apiPath}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error(`${method} ${apiPath} 失败: ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
  return json.result;
}

before(async () => {
  ({ page } = await app());
  const r = await api('POST', '/auth/login', { token: null, body: { username: USER, password: PASSWORD } });
  me = { token: String(r.node_token) };
  const name = accName('team');
  space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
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

const dialog = (title) => page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: title, exact: true }) });

async function openProject(project) {
  await go(page, `#/team/${space.id}/projects/${project.id}`);
  await page.getByRole('heading', { level: 2, name: new RegExp(project.title) }).waitFor();
}

/** 资源区里的一条资源：按看得见的文字（名称、第二行），或名称悬停提示里的类型和完整地址找。 */
const resourceCard = (text) => {
  const rows = page.getByTestId('project-resource');
  return rows.filter({ hasText: text }).or(rows.filter({ has: page.locator(`[title*=${JSON.stringify(text)}]`) }));
};

test(acc.case('D-303', '同时打开几次工作流列表后，项目的工作流下拉里只有一个 Default，写着用于这个项目'), async () => {
  const name = accName('team');
  const fresh = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${fresh.id}`));
  const project = await api('POST', `/team/v1/spaces/${fresh.id}/projects`, { body: { title: accName('proj') } });
  await Promise.all(Array.from({ length: 5 }, () => api('GET', `/team/v1/spaces/${fresh.id}/workflows`)));
  await go(page, `#/team/${fresh.id}/projects/${project.id}`);
  await page.getByRole('heading', { level: 2, name: new RegExp(project.title) }).waitFor();
  await press(page.getByRole('button', { name: '选择工作流', exact: true }));
  const defaults = page.getByRole('menuitem').filter({ hasText: '默认工作流' });
  await defaults.first().waitFor();
  assert.equal(await defaults.count(), 1, '工作流下拉里有不止一个 Default');
  assert.match(await defaults.innerText(), new RegExp(`用于：.*${project.title}`));
  await page.keyboard.press('Escape');
});

test(acc.case('D-325', '项目详情看板的空列默认都展开；「显示」里打开「折叠空列」后空列收成竖条，点竖条展开，重新打开项目还是折叠'), async () => {
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), status: 'todo', project_id: project.id } });
  await openProject(project);
  const todo = page.getByRole('region', { name: '待办', exact: true });
  await todo.locator(`[data-issue-id="${issue.id}"]`).waitFor();
  const inProgress = page.getByRole('region', { name: '进行中', exact: true });
  await inProgress.waitFor();
  await page.getByRole('region', { name: '待验收', exact: true }).waitFor();
  assert.equal(await page.locator('[data-collapsed]').count(), 0, '空列默认就折叠成了竖条');

  await press(page.getByRole('button', { name: '显示', exact: true }));
  await page.getByRole('switch', { name: '折叠空列', exact: true }).check();
  await page.keyboard.press('Escape');
  const strip = page.getByRole('button', { name: '展开「进行中」列（没有任务）', exact: true });
  await strip.waitFor();
  assert.ok((await strip.boundingBox()).width <= 48, '空列没有收成竖条');
  assert.match(await strip.innerText(), /进行中[\s\S]*0/);
  assert.equal(await inProgress.count(), 0);
  await press(strip);
  await inProgress.waitFor();

  await openProject(project);
  await todo.locator(`[data-issue-id="${issue.id}"]`).waitFor();
  await page.getByRole('button', { name: '展开「待验收」列（没有任务）', exact: true }).waitFor();
});

test(acc.case('D-326', '空项目的「待办」列写着「在这里新建第一条任务」，带「新建任务」按钮，其余列也是展开的'), async () => {
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await openProject(project);
  const todo = page.getByRole('region', { name: '待办', exact: true });
  await todo.getByText('在这里新建第一条任务', { exact: true }).waitFor();
  await page.getByRole('region', { name: '进行中', exact: true }).waitFor();
  await press(todo.getByRole('button', { name: '新建任务', exact: true }));
  const create = page.getByRole('dialog', { name: '新建任务' });
  await create.waitFor();
  await page.keyboard.press('Escape');
  await create.waitFor({ state: 'detached' });
});

test(acc.case('D-338', '新建项目：Git 地址格式不对时标红、「创建」按不了；填对后不点「完成」直接创建，资源也带上'), async () => {
  const title = accName('proj');
  const url = 'https://gitlab.example.com/acc/pending.git';
  await go(page, `#/team/${space.id}/projects`);
  await press(page.getByRole('button', { name: '新建项目' }).first());
  const create = dialog('新建项目');
  await create.waitFor();
  await create.getByLabel('名称', { exact: true }).fill(title);
  await press(create.getByRole('button', { name: '添加资源' }));
  const res = create.getByRole('group', { name: '添加资源' });
  await press(res.getByRole('radio', { name: 'Git 仓库', exact: true }));
  const field = res.getByLabel('Git 地址', { exact: true });
  const createButton = create.getByRole('button', { name: '创建', exact: true });

  await field.fill('gitlab.example.com/acc/app');
  await res.getByText(/^Git 地址格式不对/).waitFor();
  assert.equal(await field.getAttribute('aria-invalid'), 'true', '格式不对的地址没有标红');
  assert.ok(await createButton.isDisabled(), '地址格式不对，「创建」还能点');

  await field.fill(url);
  await res.getByText(/^Git 地址格式不对/).waitFor({ state: 'detached' });
  await press(createButton);

  await page.waitForFunction((t) => /#\/team\/[^/]+\/projects\/tpj_/.test(location.hash) && document.body.innerText.includes(t), title);
  await resourceCard(url).waitFor();
});

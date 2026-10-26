// Team · 工作流与自定义状态：D-226 设置里新建状态、从模板建工作流；D-227 编辑器设交接、去掉在用的列时映射任务。
// 团队空间、项目、任务经控制面对外接口准备，团队空间收尾经接口删掉（连同其中的工作流、状态、任务）。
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

async function login() {
  const r = await api('POST', '/auth/login', { body: { username: USER, password: PASSWORD } });
  return String(r.node_token);
}

async function createSpace(token) {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`, { token }));
  return space;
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

async function openWorkflows(space, query = '') {
  await go(page, `#/team/${space.id}/settings?tab=workflows${query}`);
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor();
}

test(acc.case('D-226', '设置·工作流：新建状态出现在状态库；从「研发交付」模板建工作流'), async () => {
  const token = await login();
  const space = await createSpace(token);
  await openWorkflows(space);

  await press(page.getByRole('button', { name: '新建状态', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建状态' });
  await dialog.getByLabel('名称', { exact: true }).fill('验收中');
  await press(dialog.getByRole('radio', { name: '已开始', exact: true }));
  await press(dialog.getByRole('button', { name: '保存', exact: true }));
  await dialog.waitFor({ state: 'detached' });
  const library = page.locator('#status-library');
  await library.getByText('验收中', { exact: true }).waitFor();
  const created = (await api('GET', `/team/v1/spaces/${space.id}/statuses`, { token })).find((s) => s.name === '验收中');
  assert.ok(created && created.category === 'started' && /^started_\d+$/.test(created.key), '状态没有按分类派生 key');
  await seen(library.getByText(created.key, { exact: true }), '状态库里没有显示 key');

  await press(page.getByRole('button', { name: '新建工作流' }));
  await press(page.getByRole('menuitem', { name: /研发交付/ }));
  const card = (name) => page.getByRole('button', { name: new RegExp(`^${name}`) });
  // 内置状态显示中文名（进行中 / 待验收），自建的 QA 照原名
  for (const name of ['进行中', '待验收', 'QA']) await card(name).waitFor();
  await press(page.getByRole('button', { name: '创建', exact: true }));
  await page.getByText('工作流已创建').first().waitFor();
  await press(page.getByRole('navigation').getByRole('button', { name: '工作流', exact: true }));
  const row = page.getByRole('button').filter({ hasText: '研发交付' });
  await row.getByText('QA', { exact: true }).waitFor();
  const flows = (await api('GET', `/team/v1/spaces/${space.id}/workflows`, { token })).workflows;
  const delivery = flows.find((w) => w.name === '研发交付');
  assert.deepEqual(delivery?.steps.map((s) => s.status_key),
    ['backlog', 'todo', 'in_progress', 'in_review', 'qa', 'blocked', 'done', 'cancelled'], '工作流的列不对');
});

test(acc.case('D-227', '工作流编辑器：设交接给项目负责人；去掉在用的列时为任务选目标状态'), async () => {
  const token = await login();
  const space = await createSpace(token);
  const flow = await api('POST', `/team/v1/spaces/${space.id}/workflows`, {
    token, body: { name: 'acc-流程', steps: [{ status_key: 'in_progress' }, { status_key: 'in_review' }] },
  });
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { token, body: { title: 'acc-项目' } });
  await api('POST', `/team/v1/projects/${project.id}/workflow`, { token, body: { workflow_id: flow.id } });
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    token, body: { title: 'acc-待审', project_id: project.id, status: 'in_review' },
  });
  await openWorkflows(space, `&workflow=${flow.id}`);

  await press(page.getByRole('button', { name: /^待办/ }));
  await press(page.getByRole('radio', { name: /交给成员/ }));
  await press(page.getByRole('button', { name: '选择成员', exact: true }));
  await press(page.getByRole('menuitem', { name: '项目负责人', exact: true }));
  await press(page.getByRole('button', { name: /^待验收/ }));
  await press(page.getByRole('button', { name: '移除列', exact: true }));
  await press(page.getByRole('button', { name: '保存', exact: true }));

  const mapping = page.getByRole('dialog', { name: /保存「acc-流程」/ });
  await mapping.getByText('1 个任务').first().waitFor();
  await press(mapping.getByRole('button', { name: '保存并更新 1 个任务', exact: true }));
  await mapping.waitFor({ state: 'detached' });

  const saved = await api('GET', `/team/v1/workflows/${flow.id}`, { token });
  assert.deepEqual(saved.steps.map((s) => s.status_key), ['todo', 'in_progress', 'done', 'cancelled']);
  assert.equal(saved.steps.find((s) => s.status_key === 'todo').handler.type, 'project_lead', 'todo 没有交给项目负责人');
  const moved = await api('GET', `/team/v1/issues/${issue.id}`, { token });
  assert.equal(moved.status, 'in_progress', '任务没有按映射移到 in_progress');
});

// Team · 小队：D-224 小队列表新建与归档；D-225 小队详情的成员与指引。
// 团队空间、数字员工经控制面对外接口准备，收尾经接口删空间、删数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, test, USER } from './desktop.mjs';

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

async function login(username, password) {
  const r = await api('POST', '/auth/login', { body: { username, password } });
  return { token: String(r.node_token), userId: String(r.user.id) };
}

/** 团队空间 + 若干「整个团队空间」可调用的数字员工；收尾先删空间，再删数字员工的 AI 账号。 */
async function spaceWithEmployees(token, count) {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  const emps = [];
  cleanups.push(async () => {
    await api('DELETE', `/team/v1/spaces/${space.id}`, { token });
    for (const e of emps) {
      await admin('admin_operator_node_data_cleanup', { name: e.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
      await admin('admin_operator_delete', { name: e.username });
    }
  });
  for (let i = 0; i < count; i += 1) {
    emps.push(await api('POST', `/team/v1/spaces/${space.id}/employees`, {
      token, body: { name: accName('emp'), engine: 'claude', access: 'space' },
    }));
  }
  return { space, emps };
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

const hash = () => page.evaluate(() => location.hash);

async function until(pred, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(200);
  }
  assert.fail(label);
}

test(acc.case('D-224', '小队列表：新建小队选队长，表格出现这一行；行菜单归档后消失'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emps: [lead] } = await spaceWithEmployees(me.token, 1);
  const name = accName('squad');
  await go(page, `#/team/${space.id}/squads`);
  await press(page.getByRole('button', { name: '新建小队', exact: true }));
  const dialog = page.getByRole('dialog', { name: '创建小队' });
  await dialog.getByLabel('名称', { exact: true }).fill(name);
  await dialog.getByLabel('队长', { exact: true }).selectOption({ label: lead.name });
  await press(dialog.getByRole('button', { name: '创建小队', exact: true }));
  await until(async () => /\/squads\/[^/]+$/.test(await hash()), '建好后没有进入小队详情');

  await go(page, `#/team/${space.id}/squads`);
  const row = page.getByRole('row').filter({ hasText: name });
  await row.waitFor();
  assert.ok(await row.getByText(lead.name).first().isVisible(), '队长列没有显示所选的数字员工');
  await press(page.getByRole('radio', { name: /我的/ }));
  await row.waitFor();

  await press(row.getByRole('button', { name: `${name} 的操作` }));
  await press(page.getByRole('menuitem', { name: '归档', exact: true }));
  const confirmBox = page.getByRole('dialog');
  assert.ok(await confirmBox.getByText('将被归档，该小队当前承接的任务会转交给小队负责人。此操作无法撤销').first().isVisible(),
    '归档确认框文案不对');
  await press(confirmBox.getByRole('button', { name: '归档', exact: true }));
  await row.waitFor({ state: 'detached' });
  const left = await api('GET', `/team/v1/spaces/${space.id}/squads`, { token: me.token });
  assert.ok(!left.some((s) => s.name === name), '服务端列表里还有归档的小队');
});

test(acc.case('D-225', '小队详情：队长标记、添加成员带角色、设为队长、指引保存'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emps: [lead, worker] } = await spaceWithEmployees(me.token, 2);
  const squad = await api('POST', `/team/v1/spaces/${space.id}/squads`, {
    token: me.token, body: { name: accName('squad'), leader_id: lead.id },
  });
  await go(page, `#/team/${space.id}/squads/${squad.id}`);
  const leadRow = page.getByRole('listitem', { name: lead.name });
  await leadRow.waitFor();
  assert.ok(await leadRow.getByText('队长', { exact: true }).isVisible(), '队长那行没有「队长」标记');

  await press(page.getByRole('button', { name: '添加成员', exact: true }));
  const dialog = page.getByRole('dialog', { name: '添加成员' });
  await press(dialog.getByRole('option', { name: worker.name }));
  await dialog.getByLabel('角色（可选）').fill('acc-后端');
  await press(dialog.getByRole('button', { name: '添加', exact: true }));
  const workerRow = page.getByRole('listitem', { name: worker.name });
  await workerRow.getByText('acc-后端').waitFor();

  await press(workerRow.getByRole('button', { name: `把 ${worker.name} 设为小队负责人` }));
  await workerRow.getByText('队长', { exact: true }).waitFor();
  const updated = await api('GET', `/team/v1/squads/${squad.id}`, { token: me.token });
  assert.equal(updated.leader_id, worker.id, '服务端队长没有换成新成员');

  await press(page.getByRole('tab', { name: '指引' }));
  assert.ok(await page.getByText('队长每次处理分配给此小队的任务时，都会读取这些指引。').isVisible(), '指引页签缺少说明');
  await page.getByLabel('指引', { exact: true }).fill('acc：数据库相关派给后端');
  await press(page.getByRole('button', { name: '保存', exact: true }));
  await until(async () => (await api('GET', `/team/v1/squads/${squad.id}`, { token: me.token })).instructions
    === 'acc：数据库相关派给后端', '指引没有保存到服务端');
});

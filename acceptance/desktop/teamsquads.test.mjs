// Team · 小队：D-224 小队列表新建与归档；D-225 小队详情的成员与指引；D-320 新建时多选成员；
// D-321 移出成员点了就移；D-322「已归档」筛选；D-323 在小队详情里新建数字员工并入队；
// D-1670~1672 成员行悬停图标：设为队长 / 查看 / 移出；D-1673~1674 小队指引是富文本编辑器、没改不重写；
// D-2047 详情页不分页签、指引在左栏弹窗里改；D-2048 右栏「最近工作」。
// D-335 详情页头「⋯」里归档小队；D-336 成员名字进员工详情、描述 Esc 放弃 / 点别处保存；D-463 删除已归档的小队。
// D-1997 成员列叠放头像不画框；D-2004 小队 / 数字员工详情和从小队新建数字员工的标题行是同一套面包屑。
// 团队空间、数字员工经控制面对外接口准备，收尾经接口删空间、删数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, TEAM_MODEL, test, USER } from './desktop.mjs';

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
      token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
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

/** 新建小队弹窗里的队长选择器：点开、点那个数字员工 */
async function pickLeader(dialog, name) {
  await press(dialog.getByRole('button', { name: '队长', exact: true }));
  await press(page.getByRole('listbox', { name: '队长' }).getByRole('option', { name }));
}

test(acc.case('D-224', '小队列表：新建小队选队长，表格出现这一行；行菜单归档后消失'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emps: [lead] } = await spaceWithEmployees(me.token, 1);
  const name = accName('squad');
  await go(page, `#/team/${space.id}/squads`);
  await press(page.getByRole('button', { name: '新建小队', exact: true }));
  const dialog = page.getByRole('dialog', { name: '创建小队' });
  await dialog.getByLabel('名称', { exact: true }).fill(name);
  await pickLeader(dialog, lead.name);
  await press(dialog.getByRole('button', { name: '创建小队', exact: true }));
  await until(async () => /\/squads\/[^/]+$/.test(await hash()), '建好后没有进入小队详情');

  await go(page, `#/team/${space.id}/squads`);
  const row = page.getByRole('row').filter({ hasText: name });
  await row.waitFor();
  await seen(row.getByText(lead.name).first(), '队长列没有显示所选的数字员工');
  await press(page.getByRole('radio', { name: /我的/ }));
  await row.waitFor();

  await press(row.getByRole('button', { name: `${name} 的操作` }));
  await press(page.getByRole('menuitem', { name: '归档', exact: true }));
  const confirmBox = page.getByRole('alertdialog');
  await confirmBox.getByText('将被归档，该小队当前承接的任务会转交给队长。此操作无法撤销').first().waitFor({ timeout: 5_000 });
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
  await seen(leadRow.getByText('队长', { exact: true }), '队长那行没有「队长」标记');

  await press(page.getByRole('button', { name: '添加成员', exact: true }));
  const dialog = page.getByRole('dialog', { name: '添加成员' });
  await press(dialog.getByRole('option', { name: worker.name }));
  await dialog.getByLabel('角色（可选）').fill('acc-后端');
  await press(dialog.getByRole('button', { name: '添加', exact: true }));
  const workerRow = page.getByRole('listitem', { name: worker.name });
  await workerRow.getByText('acc-后端').waitFor();

  await press(workerRow.getByRole('button', { name: `${worker.name} 的操作` }));
  await press(page.getByRole('menuitem', { name: '设为队长', exact: true }));
  await workerRow.getByText('队长', { exact: true }).waitFor();
  const updated = await api('GET', `/team/v1/squads/${squad.id}`, { token: me.token });
  assert.equal(updated.leader_id, worker.id, '服务端队长没有换成新成员');

  await press(page.getByRole('region', { name: '指引' }).getByRole('button', { name: '写指引' }));
  const editor = page.getByRole('dialog', { name: '编辑指引' });
  await editor.getByLabel('指引', { exact: true }).fill('acc：数据库相关派给后端');
  await press(editor.getByRole('button', { name: '保存', exact: true }));
  await until(async () => (await api('GET', `/team/v1/squads/${squad.id}`, { token: me.token })).instructions
    === 'acc：数据库相关派给后端', '指引没有保存到服务端');
});

test(acc.case('D-320', '新建小队时在弹窗里多选成员，建好就是完整的小队'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emps: [lead, worker] } = await spaceWithEmployees(me.token, 2);
  const name = accName('squad');
  await go(page, `#/team/${space.id}/squads`);
  await press(page.getByRole('button', { name: '新建小队', exact: true }));
  const dialog = page.getByRole('dialog', { name: '创建小队' });
  await dialog.getByLabel('名称', { exact: true }).fill(name);
  await pickLeader(dialog, lead.name);
  await press(dialog.getByRole('button', { name: '成员（可选）', exact: true }));
  const picker = page.getByRole('listbox', { name: '成员（可选）' });
  await press(picker.getByRole('option', { name: worker.name }));
  await press(picker.getByRole('option', { name: new RegExp(USER, 'i') }));
  await page.keyboard.press('Escape');
  await picker.waitFor({ state: 'detached' });
  await press(dialog.getByRole('button', { name: '创建小队', exact: true }));
  await until(async () => /\/squads\/[^/]+$/.test(await hash()), '建好后没有进入小队详情');

  await page.getByRole('listitem', { name: lead.name }).waitFor();
  await page.getByRole('listitem', { name: worker.name }).waitFor();
  const squadId = decodeURIComponent((await hash()).split('/').pop());
  const members = await api('GET', `/team/v1/squads/${squadId}/members`, { token: me.token });
  assert.deepEqual(members.map((m) => m.member_type).sort(), ['employee', 'employee', 'member'], '服务端成员不是队长 + 数字员工 + 我');
  assert.ok(members.some((m) => m.member_id === worker.id), '服务端成员里没有勾选的数字员工');
});

test(acc.case('D-321', '移出小队成员点了就移，不再确认'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emps: [lead, worker] } = await spaceWithEmployees(me.token, 2);
  const squad = await api('POST', `/team/v1/spaces/${space.id}/squads`, {
    token: me.token, body: { name: accName('squad'), leader_id: lead.id },
  });
  await api('POST', `/team/v1/squads/${squad.id}/members`, {
    token: me.token, body: { member_type: 'employee', member_id: worker.id, role: '' },
  });
  await go(page, `#/team/${space.id}/squads/${squad.id}`);
  const workerRow = page.getByRole('listitem', { name: worker.name });
  await workerRow.waitFor();

  await press(workerRow.getByRole('button', { name: `${worker.name} 的操作` }));
  await press(page.getByRole('menuitem', { name: '移出小队', exact: true }));
  await workerRow.waitFor({ state: 'detached' });
  assert.equal(await page.getByRole('alertdialog').count(), 0, '移出时还弹了确认框');
  await seen(page.getByText('已移除成员', { exact: true }), '移出后没有「已移除成员」提示');
  const left = await api('GET', `/team/v1/squads/${squad.id}/members`, { token: me.token });
  assert.ok(!left.some((m) => m.member_id === worker.id), '移出后服务端成员里还有他');
});

test(acc.case('D-322', '归档的小队在「已归档」里找得回来，详情只读'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emps: [lead] } = await spaceWithEmployees(me.token, 1);
  const name = accName('squad');
  const squad = await api('POST', `/team/v1/spaces/${space.id}/squads`, { token: me.token, body: { name, leader_id: lead.id } });
  await api('DELETE', `/team/v1/squads/${squad.id}`, { token: me.token });

  await go(page, `#/team/${space.id}/squads`);
  await press(page.getByRole('radio', { name: /全部/ }));
  await page.getByRole('radio', { name: /已归档 1/ }).waitFor();
  assert.equal(await page.getByRole('row').filter({ hasText: name }).count(), 0, '「全部」里还有归档的小队');
  await press(page.getByRole('radio', { name: /已归档/ }));
  const row = page.getByRole('row').filter({ hasText: name });
  await row.waitFor();
  await seen(row.getByText('已归档', { exact: true }), '归档的小队那行没有「已归档」标记');
  await press(row.getByText(name, { exact: true }));
  await until(async () => (await hash()).endsWith(`/squads/${squad.id}`), '点归档的小队没有进入详情');
  await seen(page.locator('header').getByText('已归档', { exact: true }), '详情页头没有「已归档」标记');
  await page.getByRole('listitem', { name: lead.name }).waitFor();
  assert.equal(await page.getByRole('button', { name: '添加成员', exact: true }).count(), 0, '归档的小队还能添加成员');
  assert.equal(await page.getByRole('button', { name: '归档', exact: true }).count(), 0, '归档的小队还有「归档」按钮');
});

test(acc.case('D-323', '在小队详情里新建数字员工，建好直接成为小队成员'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emps } = await spaceWithEmployees(me.token, 1);
  const squad = await api('POST', `/team/v1/spaces/${space.id}/squads`, {
    token: me.token, body: { name: accName('squad'), leader_id: emps[0].id },
  });
  const name = accName('emp');
  await go(page, `#/team/${space.id}/squads/${squad.id}`);
  await page.getByRole('listitem', { name: emps[0].name }).waitFor();
  await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
  await press(page.getByText('从空白开始', { exact: true }));
  await page.getByLabel('名称', { exact: true }).fill(name);
  await press(page.getByRole('radio', { name: 'Claude Code', exact: true }));
  await press(page.getByRole('button', { name: '更换头像', exact: true }));
  await press(page.locator('[data-avatar-popover] [role="tabpanel"] button').first());
  await press(page.getByRole('button', { name: '创建', exact: true }));
  const created = await until(async () => (await api('GET', `/team/v1/spaces/${space.id}/employees`, { token: me.token }))
    .find((e) => e.name === name), '数字员工没有建出来');
  emps.push(created);
  await page.getByRole('listitem', { name }).waitFor({ timeout: 10_000 });
  const members = await api('GET', `/team/v1/squads/${squad.id}/members`, { token: me.token });
  assert.ok(members.some((m) => m.member_id === created.id), '新数字员工没有加进小队');
  assert.ok((await hash()).endsWith(`/squads/${squad.id}`), '建完离开了小队详情');
});

test(acc.case('D-335', '小队详情标题行是「小队 › 小队名」面包屑，归档收在页头「⋯」里，确认后回到列表'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emps: [lead] } = await spaceWithEmployees(me.token, 1);
  const name = accName('squad');
  const squad = await api('POST', `/team/v1/spaces/${space.id}/squads`, { token: me.token, body: { name, leader_id: lead.id } });
  await go(page, `#/team/${space.id}/squads/${squad.id}`);
  const header = page.locator('header').filter({ hasText: name });
  await seen(header.getByRole('button', { name: '小队', exact: true }), '页头没有回到「小队」的入口');
  assert.equal(await page.getByRole('button', { name: '归档', exact: true }).count(), 0, '页头还有单独的「归档」按钮');

  await press(header.getByRole('button', { name: '小队操作', exact: true }));
  await press(page.getByRole('menuitem', { name: '归档小队', exact: true }));
  const confirmBox = page.getByRole('alertdialog');
  await confirmBox.getByText('此操作无法撤销').first().waitFor({ timeout: 5_000 });
  await press(confirmBox.getByRole('button', { name: '归档', exact: true }));
  await until(async () => (await hash()).endsWith(`/team/${space.id}/squads`), '归档后没有回到小队列表');
  const left = await api('GET', `/team/v1/spaces/${space.id}/squads`, { token: me.token });
  assert.ok(!left.some((s) => s.id === squad.id), '服务端列表里还有归档的小队');
});

test(acc.case('D-336', '小队成员名字点了进数字员工详情；描述按 Esc 放弃，点别处自动保存'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emps: [lead] } = await spaceWithEmployees(me.token, 1);
  const squad = await api('POST', `/team/v1/spaces/${space.id}/squads`, {
    token: me.token, body: { name: accName('squad'), leader_id: lead.id, description: 'acc-原描述' },
  });
  const description = async () => (await api('GET', `/team/v1/squads/${squad.id}`, { token: me.token })).description;
  await go(page, `#/team/${space.id}/squads/${squad.id}`);
  await page.getByRole('listitem', { name: lead.name }).waitFor();

  await press(page.getByRole('button', { name: '描述', exact: true }));
  const box = page.getByRole('textbox', { name: '描述', exact: true });
  await box.fill('acc-不要的描述');
  await box.press('Escape');
  await box.waitFor({ state: 'detached' });
  await seen(page.getByText('acc-原描述', { exact: true }), 'Esc 后没有回到原描述');
  assert.equal(await description(), 'acc-原描述', 'Esc 后服务端描述被改了');

  await press(page.getByRole('button', { name: '描述', exact: true }));
  await box.fill('acc-新描述');
  await page.getByRole('heading', { name: '最近工作', exact: true }).click();
  await box.waitFor({ state: 'detached' });
  await until(async () => (await description()) === 'acc-新描述', '点别处后描述没有保存到服务端');

  await press(page.getByRole('listitem', { name: lead.name }).getByRole('button', { name: lead.name, exact: true }));
  await until(async () => (await hash()).endsWith(`/employees/${lead.id}`), '点成员名字没有进入数字员工详情');
});

test(acc.case('D-463', '已归档的小队行菜单只有「删除」，删掉后「已归档」里也没有'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emps: [lead] } = await spaceWithEmployees(me.token, 1);
  const name = accName('squad');
  const squad = await api('POST', `/team/v1/spaces/${space.id}/squads`, { token: me.token, body: { name, leader_id: lead.id } });
  await api('DELETE', `/team/v1/squads/${squad.id}`, { token: me.token });

  await go(page, `#/team/${space.id}/squads`);
  await press(page.getByRole('radio', { name: /已归档/ }));
  const row = page.getByRole('row').filter({ hasText: name });
  await press(row.getByRole('button', { name: `${name} 的操作` }));
  const items = (await page.getByRole('menu').getByRole('menuitem').allInnerTexts()).map((t) => t.trim());
  assert.deepEqual(items, ['删除'], `已归档小队的行菜单不对，实际：${items.join(' / ')}`);
  await press(page.getByRole('menuitem', { name: '删除', exact: true }));
  const confirmBox = page.getByRole('alertdialog');
  await confirmBox.getByText('将被永久删除，「已归档」里也不再显示').first().waitFor({ timeout: 5_000 });
  await press(confirmBox.getByRole('button', { name: '删除', exact: true }));
  await row.waitFor({ state: 'detached' });
  const left = await api('GET', `/team/v1/spaces/${space.id}/squads?include_archived=true`, { token: me.token });
  assert.ok(!left.some((s) => s.id === squad.id), '服务端「已归档」列表里还有这个小队');
});

async function squadWithWorker(withWorker = true) {
  const me = await login(USER, PASSWORD);
  const { space, emps: [lead, worker] } = await spaceWithEmployees(me.token, 2);
  const squad = await api('POST', `/team/v1/spaces/${space.id}/squads`, {
    token: me.token, body: { name: accName('squad'), leader_id: lead.id },
  });
  if (withWorker) {
    await api('POST', `/team/v1/squads/${squad.id}/members`, {
      token: me.token, body: { member_type: 'employee', member_id: worker.id, role: '' },
    });
  }
  return { me, space, squad, lead, worker };
}

test(acc.case('D-1670', '成员行悬停直接出图标：一下设为队长、一下进员工详情'), async () => {
  const { me, space, squad, lead, worker } = await squadWithWorker();
  await go(page, `#/team/${space.id}/squads/${squad.id}`);
  const workerRow = page.getByRole('listitem', { name: worker.name });
  await workerRow.waitFor();
  await workerRow.hover();
  await press(workerRow.getByRole('button', { name: `查看 ${worker.name}`, exact: true }));
  await until(async () => (await hash()).endsWith(`/employees/${worker.id}`), '点「查看」图标没有进入数字员工详情');

  await go(page, `#/team/${space.id}/squads/${squad.id}`);
  await workerRow.waitFor();
  await workerRow.hover();
  await press(workerRow.getByRole('button', { name: `把 ${worker.name} 设为队长`, exact: true }));
  await workerRow.getByText('队长', { exact: true }).waitFor();
  const updated = await api('GET', `/team/v1/squads/${squad.id}`, { token: me.token });
  assert.equal(updated.leader_id, worker.id, '服务端队长没有换成点的那名成员');
  assert.notEqual(updated.leader_id, lead.id);
});

test(acc.case('D-1671', '队长那行只有「查看」图标'), async () => {
  const { space, squad, lead } = await squadWithWorker();
  await go(page, `#/team/${space.id}/squads/${squad.id}`);
  const leadRow = page.getByRole('listitem', { name: lead.name });
  await leadRow.waitFor();
  await leadRow.hover();
  await seen(leadRow.getByRole('button', { name: `查看 ${lead.name}`, exact: true }), '队长那行没有「查看」图标');
  assert.equal(await leadRow.getByRole('button', { name: `把 ${lead.name} 设为队长` }).count(), 0, '队长那行还有「设为队长」图标');
  assert.equal(await leadRow.getByRole('button', { name: `把 ${lead.name} 移出小队` }).count(), 0, '队长那行有「移出」图标');
});

test(acc.case('D-1672', '悬停图标「移出」点了就移，没有确认框'), async () => {
  const { me, space, squad, worker } = await squadWithWorker();
  await go(page, `#/team/${space.id}/squads/${squad.id}`);
  const workerRow = page.getByRole('listitem', { name: worker.name });
  await workerRow.waitFor();
  await workerRow.hover();
  await press(workerRow.getByRole('button', { name: `把 ${worker.name} 移出小队`, exact: true }));
  await workerRow.waitFor({ state: 'detached' });
  assert.equal(await page.getByRole('alertdialog').count(), 0, '移出成员还弹了确认框');
  await seen(page.getByText('已移除成员', { exact: true }), '移出后没有「已移除成员」提示');
  const left = await api('GET', `/team/v1/squads/${squad.id}/members`, { token: me.token });
  assert.ok(!left.some((m) => m.member_id === worker.id), '服务端成员里还有被移出的那名成员');
});

test(acc.case('D-1673', '小队指引是富文本编辑器，Markdown 原样存'), async () => {
  const { me, space, squad } = await squadWithWorker(false);
  await go(page, `#/team/${space.id}/squads/${squad.id}`);
  await press(page.getByRole('region', { name: '指引' }).getByRole('button', { name: '写指引' }));
  const editor = page.getByRole('dialog', { name: '编辑指引' });
  const box = editor.getByLabel('指引', { exact: true });
  await box.click();
  await page.keyboard.type('**acc 加粗**');
  await seen(box.locator('strong', { hasText: 'acc 加粗' }), '输入 **…** 后没有变成加粗字');
  await press(editor.getByRole('button', { name: '保存', exact: true }));
  await until(async () => (await api('GET', `/team/v1/squads/${squad.id}`, { token: me.token })).instructions
    === '**acc 加粗**', '指引没有按 Markdown 原样存到服务端');
});

test(acc.case('D-1674', '已有的纯文本指引打开不改，保存按钮是灰的，服务端字节不变'), async () => {
  const { me, space, squad } = await squadWithWorker(false);
  const legacy = 'acc 旧指引第一行\n1) acc 第二行\n\n\nacc 隔了两个空行';
  await api('PATCH', `/team/v1/squads/${squad.id}`, { token: me.token, body: { instructions: legacy } });
  await go(page, `#/team/${space.id}/squads/${squad.id}`);
  const section = page.getByRole('region', { name: '指引' });
  await seen(section.getByText('acc 旧指引第一行'), '左栏没有显示已有指引');
  await press(section.getByRole('button', { name: '编辑' }));
  const editor = page.getByRole('dialog', { name: '编辑指引' });
  const box = editor.getByLabel('指引', { exact: true });
  await seen(box.getByText('acc 旧指引第一行'), '编辑弹窗里没有显示已有指引');
  assert.ok(await editor.getByRole('button', { name: '保存', exact: true }).isDisabled(), '没改就能点「保存」');
  await box.click();
  await press(editor.getByRole('button', { name: '取消', exact: true }));
  await editor.waitFor({ state: 'detached' });
  assert.equal(await page.getByRole('alertdialog').count(), 0, '没改动，关弹窗却问要不要放弃');
  await press(section.getByRole('button', { name: '编辑' }));
  await seen(editor.getByLabel('指引', { exact: true }), '再次打开编辑弹窗后编辑器没了');
  await page.waitForTimeout(1_500);
  const now = await api('GET', `/team/v1/squads/${squad.id}`, { token: me.token });
  assert.equal(now.instructions, legacy, '没改动指引，服务端的字节却变了');
});

test(acc.case('D-2047', '小队详情不分页签：指引在左栏，弹窗里改，改了没保存关窗先问'), async () => {
  const { me, space, squad, worker } = await squadWithWorker(true);
  await api('PATCH', `/team/v1/squads/${squad.id}`, { token: me.token, body: { instructions: 'acc 旧规则' } });
  await go(page, `#/team/${space.id}/squads/${squad.id}`);
  await page.getByRole('listitem', { name: worker.name }).waitFor();
  assert.equal(await page.getByRole('tab').count(), 0, '小队详情还有页签');
  await seen(page.getByRole('heading', { name: '最近工作', exact: true }), '成员下面没有「最近工作」');
  const section = page.getByRole('region', { name: '指引' });
  await seen(section.getByText('acc 旧规则'), '左栏没有按正文显示指引');

  await press(section.getByRole('button', { name: '编辑' }));
  const editor = page.getByRole('dialog', { name: '编辑指引' });
  const box = editor.getByLabel('指引', { exact: true });
  await box.click();
  await page.keyboard.press('End');
  await page.keyboard.type('，acc 新规则');
  await press(editor.getByRole('button', { name: '取消', exact: true }));
  const ask = page.getByRole('alertdialog');
  await seen(ask.getByText('放弃未保存的修改？'), '改了没保存关弹窗没有先问');
  await press(ask.getByRole('button', { name: '继续编辑' }));
  await ask.waitFor({ state: 'detached' });
  await seen(editor, '选「继续编辑」后弹窗被关掉了');
  await press(editor.getByRole('button', { name: '保存', exact: true }));
  await editor.waitFor({ state: 'detached' });
  await until(async () => (await api('GET', `/team/v1/squads/${squad.id}`, { token: me.token })).instructions
    === 'acc 旧规则，acc 新规则', '指引没有保存到服务端');
  await seen(section.getByText('acc 旧规则，acc 新规则'), '保存后左栏没有显示新指引');
});

test(acc.case('D-2048', '小队详情「最近工作」列出派给小队的任务，点一行进任务；没有任务时能新建'), async () => {
  const { me, space, squad } = await squadWithWorker(false);
  await go(page, `#/team/${space.id}/squads/${squad.id}`);
  const work = page.getByRole('region', { name: '最近工作' });
  await seen(work.getByText('还没有派给这个小队的任务'), '没有任务时没有说明');
  await seen(work.getByRole('button', { name: '新建任务' }), '没有任务时没有「新建任务」');

  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    token: me.token,
    body: { title: accName('squad-work'), status: 'backlog', assignee_type: 'squad', assignee_id: squad.id, suppress_run: true },
  });
  const row = work.getByRole('button', { name: new RegExp(issue.identifier) });
  await seen(row, '派给小队的任务没有出现在「最近工作」里', 10_000);
  await seen(row.getByText(issue.title), '「最近工作」那行没有任务标题');
  await press(row);
  await until(async () => (await hash()).endsWith(`/issues/${issue.id}`), '点「最近工作」那行没有进入任务详情');
});

test(acc.case('D-1997', '小队成员列叠放头像不画框：悬停行上没有描边，头像之间是挖出来的透明缝，有图的头像不垫底色'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emps: [lead, ...workers] } = await spaceWithEmployees(me.token, 4);
  const name = accName('squad');
  const squad = await api('POST', `/team/v1/spaces/${space.id}/squads`, { token: me.token, body: { name, leader_id: lead.id } });
  for (const w of workers) {
    await api('POST', `/team/v1/squads/${squad.id}/members`, { token: me.token, body: { member_type: 'employee', member_id: w.id, role: '' } });
  }
  await go(page, `#/team/${space.id}/squads`);
  const row = page.getByRole('row').filter({ hasText: name });
  await row.waitFor();
  const stack = row.locator('[data-avatar-stack]');
  await seen(stack.locator('[data-avatar-more]').getByText('+1', { exact: true }), '成员列末尾没有「+1」');
  await row.hover();
  const looks = await stack.evaluate((el) => ({
    items: [...el.children].map((c) => getComputedStyle(c).maskImage),
    framed: [...el.querySelectorAll('*')].filter((n) => {
      const s = getComputedStyle(n);
      return s.boxShadow !== 'none' || parseFloat(s.borderTopWidth) > 0 || (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0);
    }).length,
    padded: [...el.querySelectorAll('img')].filter((img) => getComputedStyle(img.parentElement).backgroundColor !== 'rgba(0, 0, 0, 0)').length,
    images: el.querySelectorAll('img').length,
  }));
  assert.equal(looks.items.length, 4, `成员列应是 3 个头像加「+1」，实际 ${looks.items.length} 项`);
  assert.equal(looks.framed, 0, '成员列的头像还带描边 / 边框 / 阴影');
  looks.items.slice(0, 3).forEach((m, i) => assert.ok(m.startsWith('url("data:image/svg+xml'), `第 ${i + 1} 个头像没有挖透明缝：${m}`));
  assert.equal(looks.items[3], 'none', '最上面的「+1」不该被挖');
  assert.equal(looks.images, 3, '数字员工头像应该都是图片');
  assert.equal(looks.padded, 0, '有图片的头像下面还垫着底色');
});

/** 详情页标题行（有 h1 的那个 header）：高度、标题字号、箭头分隔符个数、文字 */
async function crumbLook(text) {
  const header = page.locator('header').filter({ has: page.locator('h1') }).filter({ hasText: text });
  await header.waitFor();
  const look = await header.evaluate((h) => ({
    height: h.getBoundingClientRect().height,
    fontSize: getComputedStyle(h.querySelector('h1')).fontSize,
    chevrons: h.querySelectorAll('h1 svg.lucide-chevron-right').length,
    text: h.querySelector('h1').textContent,
  }));
  return { header, ...look };
}

test(acc.case('D-2004', '小队详情、数字员工详情、从小队新建数字员工的标题行是同一套面包屑'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emps: [lead] } = await spaceWithEmployees(me.token, 1);
  const name = accName('squad');
  const squad = await api('POST', `/team/v1/spaces/${space.id}/squads`, { token: me.token, body: { name, leader_id: lead.id } });

  await go(page, `#/team/${space.id}/squads/${squad.id}`);
  const squadCrumb = await crumbLook(name);
  assert.ok(squadCrumb.height <= 47, `小队详情还是大页头，高 ${squadCrumb.height}px`);
  assert.equal(squadCrumb.fontSize, '14px', '小队详情标题还是大字号');
  assert.equal(squadCrumb.chevrons, 1, '小队详情应是「小队 › 小队名」');
  await seen(squadCrumb.header.getByRole('button', { name: '小队', exact: true }), '小队详情面包屑没有「小队」');

  await go(page, `#/team/${space.id}/employees/${lead.id}`);
  const empCrumb = await crumbLook(lead.name);
  assert.equal(empCrumb.fontSize, '14px', '数字员工详情标题字号和小队详情不一样');
  assert.equal(empCrumb.chevrons, 1, '数字员工详情应是「数字员工 › 员工名」');
  assert.ok(!empCrumb.text.includes('/'), `数字员工详情面包屑还用「/」分隔：${empCrumb.text}`);
  await seen(empCrumb.header.getByRole('button', { name: '数字员工', exact: true }), '数字员工详情面包屑没有「数字员工」');

  await go(page, `#/team/${space.id}/squads/${squad.id}`);
  await page.getByRole('listitem', { name: lead.name }).waitFor();
  await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
  const createCrumb = await crumbLook('新建数字员工');
  assert.equal(createCrumb.chevrons, 2, `从小队新建应是「小队 › 小队名 › 新建数字员工」：${createCrumb.text}`);
  await press(createCrumb.header.getByRole('button', { name, exact: true }));
  await until(async () => (await hash()).endsWith(`/squads/${squad.id}`), '点面包屑里的小队名没有回到小队详情');
});

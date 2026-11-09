// Team · 工作流与自定义状态：D-226 设置里新建状态、从模板建工作流；D-227 编辑器设交接、去掉在用的列时映射任务；
// D-900 项目看板列头改交接、只用于本项目；D-2263 列压到最窄时状态名不折行；D-901 完整流程面板与任务详情的流程卡；D-902 新建任务「创建后交给 X」。
// D-2054 成员用模板建工作流、空间里缺模板要的状态：提示写出缺哪个、保存不可点；管理员补上后可以保存（照 Multica #9388）。
// D-2081 编辑器里新建状态后不用先保存就能设交接（照 Multica #9385）；D-2085 流程卡「管理工作流…」（照 Multica #9352）；D-2088 交接去向的文案（照 Multica #9414）。
// 团队空间、项目、任务经控制面对外接口准备，团队空间收尾经接口删掉（连同其中的工作流、状态、任务）。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, TEAM_MODEL, test, USER } from './desktop.mjs';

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

/** 带用户 id 的登录（要把人加进空间、或用临时号时用） */
async function loginAs(username = USER, password = PASSWORD) {
  const r = await api('POST', '/auth/login', { body: { username, password } });
  return { token: String(r.node_token), userId: String(r.user.id) };
}

/** 我在这个团队空间里的成员行：id 和显示名 */
async function myself(token, space) {
  const m = (await api('GET', `/team/v1/spaces/${space.id}/members`, { token })).find((x) => x.role === 'owner');
  return { id: m.user_id, name: m.display_name || m.username };
}

async function until(pred, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(250);
  }
  assert.fail(label);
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

async function openProject(space, project) {
  await go(page, `#/team/${space.id}/projects/${project.id}`);
  await page.getByRole('heading', { level: 2, name: new RegExp(project.title) }).waitFor();
}

/** 建 acc- 工作流（进行中、待验收，`handoffs` 给某几列设交接），让这些项目都用它 */
async function sharedFlow(token, space, projects, handoffs = {}) {
  const steps = ['in_progress', 'in_review'].map((k) => ({ status_key: k, ...(handoffs[k] ? { handler: handoffs[k] } : {}) }));
  if (handoffs.todo) steps.unshift({ status_key: 'todo', handler: handoffs.todo });
  const flow = await api('POST', `/team/v1/spaces/${space.id}/workflows`, { token, body: { name: accName('flow'), steps } });
  for (const p of projects) await api('POST', `/team/v1/projects/${p.id}/workflow`, { token, body: { workflow_id: flow.id } });
  return flow;
}

async function openWorkflows(space, query = '') {
  await go(page, `#/settings?space=${space.id}&team=workflows${query}`);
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
  assert.equal(await library.getByText(created.key, { exact: true }).count(), 0, '状态库里不该显示 key');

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
  await press(page.getByRole('option', { name: '项目负责人', exact: true }));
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

test(acc.case('D-2081', '工作流编辑器里新建状态：加完直接选中它，不用先保存就能设交接，保存一次就带上交接'), async () => {
  const token = await login();
  const space = await createSpace(token);
  const flow = await api('POST', `/team/v1/spaces/${space.id}/workflows`, {
    token, body: { name: accName('flow'), steps: [{ status_key: 'in_progress' }, { status_key: 'in_review' }] },
  });
  await openWorkflows(space, `&workflow=${flow.id}`);
  const name = accName('打磨');
  await press(page.getByRole('button', { name: '添加步骤', exact: true }));
  await press(page.getByRole('menuitem', { name: '新建状态…', exact: true }));
  await page.getByRole('textbox', { name: '状态名称', exact: true }).fill(name);
  await press(page.getByRole('button', { name: '添加', exact: true }));
  // 右栏直接是新状态，交接选项就在这里（以前要先保存）
  await page.getByRole('heading', { name, exact: true }).waitFor();
  assert.equal(await page.getByText('先保存工作流', { exact: false }).count(), 0, '还在提示先保存');
  await press(page.getByRole('radio', { name: /交给成员/ }));
  await press(page.getByRole('button', { name: '选择成员', exact: true }));
  await press(page.getByRole('option', { name: '项目负责人', exact: true }));
  await press(page.getByRole('button', { name: '保存', exact: true }));
  const saved = await until(async () => {
    const w = await api('GET', `/team/v1/workflows/${flow.id}`, { token });
    return w.steps.length > 4 ? w : null;
  }, '保存后工作流里没有新状态');
  const statuses = await api('GET', `/team/v1/spaces/${space.id}/statuses`, { token });
  const created = statuses.find((x) => x.name === name);
  assert.ok(created, '新状态没建出来');
  assert.equal(saved.steps.find((x) => x.status_key === created.key)?.handler.type, 'project_lead', '新状态的交接没跟着保存');
  // 保存后仍选中这一列（不跳回「待办」）
  await page.getByRole('heading', { name, exact: true }).waitFor();
});

test(acc.case('D-2088', '工作流编辑器给一列选「交给数字员工」→ 去向写「完成后进入」「打回时退回到」，下面一行说明两项都写进说明、受阻用「受阻」不用退回'), async () => {
  const token = await login();
  const space = await createSpace(token);
  const flow = await api('POST', `/team/v1/spaces/${space.id}/workflows`, {
    token, body: { name: accName('flow'), steps: [{ status_key: 'in_progress' }, { status_key: 'in_review' }] },
  });
  await openWorkflows(space, `&workflow=${flow.id}`);
  await press(page.getByRole('button', { name: /^进行中/ }));
  await press(page.getByRole('radio', { name: /交给数字员工/ }));
  await page.getByText('完成后进入', { exact: true }).waitFor();
  await page.getByText('打回时退回到', { exact: true }).waitFor();
  assert.equal(await page.getByText('需要修改时退回', { exact: true }).count(), 0, '还是旧的「需要修改时退回」');
  await page.getByText(/两项都会写进处理人收到的说明里.*受阻用「受阻」/).waitFor();
});

test(acc.case('D-2096', '工作流交接选数字员工 / 成员：带搜索的弹出列表、有头像，成员列表第一项是项目负责人'), async () => {
  const me = await loginAs();
  const space = await createSpace(me.token);
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    token: me.token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  const flow = await api('POST', `/team/v1/spaces/${space.id}/workflows`, {
    token: me.token, body: { name: accName('flow'), steps: [{ status_key: 'in_progress' }, { status_key: 'in_review' }] },
  });
  await openWorkflows(space, `&workflow=${flow.id}`);
  await press(page.getByRole('button', { name: /^进行中/ }));

  await press(page.getByRole('radio', { name: /交给数字员工/ }));
  const empField = page.getByRole('button', { name: '选择数字员工', exact: true });
  // 外框跟同一面板里「完成后进入」的下拉一样（高度、圆角、字号）
  const shape = (el) => el.evaluate((n) => {
    const st = getComputedStyle(n);
    return { height: n.getBoundingClientRect().height, radius: st.borderTopLeftRadius, font: st.fontSize };
  });
  assert.deepEqual(await shape(empField), await shape(page.getByRole('button', { name: '完成后进入', exact: true })), '「选择数字员工」和「完成后进入」两个框长得不一样');
  await press(empField);
  const empList = page.getByRole('listbox', { name: '选择数字员工' });
  await empList.waitFor();
  await empList.locator('xpath=..').getByPlaceholder('搜索…', { exact: true }).waitFor();
  const empRow = empList.locator(`[role="option"][data-value="employee:${emp.id}"]`);
  await empRow.locator('[data-avatar]').waitFor();
  await press(empRow);
  await empList.waitFor({ state: 'detached' });
  await empField.locator('[data-avatar]').waitFor();
  assert.ok((await empField.innerText()).includes(emp.name), '选中后框里没显示这个数字员工');

  await press(page.getByRole('radio', { name: /^交给成员/ }));
  await press(page.getByRole('button', { name: '选择成员', exact: true }));
  const memberList = page.getByRole('listbox', { name: '选择成员' });
  await memberList.waitFor();
  assert.equal((await memberList.getByRole('option').first().innerText()).trim(), '项目负责人', '成员列表第一项不是「项目负责人」');
  await memberList.locator(`[role="option"][data-value="member:${me.userId}"] [data-avatar]`).waitFor();
});

test(acc.case('D-900', '项目看板列头「交给…」：改共用工作流的一列时问用在哪，选只用于本项目 → 复制一份给本项目'), async () => {
  const token = await login();
  const space = await createSpace(token);
  const first = await api('POST', `/team/v1/spaces/${space.id}/projects`, { token, body: { title: accName('proj') } });
  const second = await api('POST', `/team/v1/spaces/${space.id}/projects`, { token, body: { title: accName('proj') } });
  const flow = await sharedFlow(token, space, [first, second]);
  await openProject(space, first);

  const column = page.getByRole('region', { name: '进行中', exact: true });
  await column.locator('header').hover();
  await press(column.getByRole('button', { name: '交给…', exact: true }));
  await page.getByText('任务进入「进行中」时', { exact: true }).waitFor();
  await page.getByText(`属于「${flow.name}」，也用于 ${second.title}`, { exact: true }).waitFor();
  await press(page.getByRole('radio', { name: /^交给成员/ }));
  await press(page.getByRole('button', { name: '选择成员', exact: true }));
  await press(page.getByRole('option', { name: '项目负责人', exact: true }));
  await page.getByText('这次修改用在哪？', { exact: true }).waitFor();
  await press(page.getByRole('radio', { name: new RegExp(`^只用于${first.title}`) }));
  await press(page.getByRole('button', { name: '保存', exact: true }));
  await page.getByText(`已保存到「${flow.name} (${first.title})」，只有${first.title}使用`).first().waitFor();
  await column.getByRole('button', { name: '交给 项目负责人', exact: true }).waitFor();

  const flows = (await api('GET', `/team/v1/spaces/${space.id}/workflows`, { token })).workflows;
  const copy = flows.find((w) => w.name === `${flow.name} (${first.title})`);
  assert.ok(copy, '没有复制出「工作流 (项目)」');
  assert.deepEqual(copy.project_ids, [first.id], '副本不是只给第一个项目用');
  assert.equal(copy.steps.find((s) => s.status_key === 'in_progress').handler.type, 'project_lead', '副本的进行中没有交给项目负责人');
  const original = flows.find((w) => w.id === flow.id);
  assert.deepEqual(original.project_ids, [second.id], '原工作流不再只给第二个项目用');
  assert.equal(original.steps.find((s) => s.status_key === 'in_progress').handler.type, 'none', '原工作流的进行中被改了');
});

test(acc.case('D-901', '项目看板「工作流 → 查看完整流程」列出每列交给谁、点开一列是交接表单；任务详情的流程卡标出当前列'), async () => {
  const token = await login();
  const space = await createSpace(token);
  const me = await myself(token, space);
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, {
    token, body: { title: accName('proj'), lead_type: 'member', lead_id: me.id },
  });
  const flow = await sharedFlow(token, space, [project], { in_review: { type: 'project_lead' } });
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    token, body: { title: accName('issue'), project_id: project.id, status: 'in_review' },
  });
  await openProject(space, project);

  await page.getByRole('button', { name: `工作流：${flow.name}`, exact: true }).click(); // radix 菜单用真实点击打开
  await press(page.getByRole('menuitem', { name: '查看完整流程' }));
  const panel = page.getByRole('dialog', { name: `「${flow.name}」工作流` });
  await panel.waitFor();
  const step = (key) => panel.locator(`[data-flow-step="${key}"]`);
  await step('in_review').getByText(`${me.name}（项目负责人）`, { exact: true }).waitFor();
  await step('done').getByText('不交接', { exact: true }).waitFor();
  await press(step('in_review').getByRole('button').first());
  const member = panel.getByRole('radio', { name: /^交给成员/ });
  await member.waitFor();
  assert.equal(await member.getAttribute('aria-checked'), 'true', '展开的交接表单没有选中「交给成员」');
  await page.keyboard.press('Escape');
  await panel.waitFor({ state: 'detached' });

  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  const card = page.getByRole('button', { name: new RegExp(`${flow.name}\\s*（跟随项目）`) });
  await card.waitFor();
  await press(card);
  const current = page.locator('li[aria-current="step"]');
  await current.waitFor();
  assert.ok((await current.innerText()).includes(`${me.name}（项目负责人）`), `流程卡的当前行不对：${await current.innerText()}`);
  await page.keyboard.press('Escape');
});

test(acc.case('D-2085', '任务详情的流程卡底部有「管理工作流…」（我是空间所有者），点了打开这份工作流的编辑器'), async () => {
  const token = await login();
  const space = await createSpace(token);
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { token, body: { title: accName('proj') } });
  const flow = await sharedFlow(token, space, [project]);
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    token, body: { title: accName('issue'), project_id: project.id, status: 'in_progress' },
  });
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  const card = page.getByRole('button', { name: new RegExp(`${flow.name}\\s*（跟随项目）`) });
  await card.waitFor();
  await press(card);
  await press(page.getByRole('button', { name: '管理工作流…', exact: true }));
  await until(async () => (await page.evaluate(() => location.hash)).includes(`settings?tab=workflows&workflow=${flow.id}`), '没有打开这份工作流的编辑器');
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor();
});

test(acc.case('D-902', '新建任务：项目工作流的待办交给项目负责人时写「创建后交给 X」，选了负责人或换到不交接的状态就不写'), async () => {
  const token = await login();
  const space = await createSpace(token);
  const me = await myself(token, space);
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, {
    token, body: { title: accName('proj'), lead_type: 'member', lead_id: me.id },
  });
  await sharedFlow(token, space, [project], { todo: { type: 'project_lead' } });
  await openProject(space, project);

  const todo = page.getByRole('region', { name: '待办', exact: true });
  await press(todo.getByRole('button', { name: '在「待办」里新建任务', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建任务' });
  const hint = dialog.getByTestId('create-handoff-hint');
  await dialog.getByText(`创建后交给 ${me.name}（项目负责人）`, { exact: true }).waitFor();
  await press(dialog.getByRole('button', { name: '负责人', exact: true }));
  await press(page.getByRole('option', { name: new RegExp(me.name) }).first());
  await until(async () => (await hint.count()) === 0, '选了负责人后还写着「创建后交给」');
  await press(dialog.getByRole('button', { name: '负责人', exact: true }));
  await press(page.getByRole('option', { name: /^无负责人/ }));
  await dialog.getByText(`创建后交给 ${me.name}（项目负责人）`, { exact: true }).waitFor();
  await press(dialog.getByRole('button', { name: '状态', exact: true }));
  await press(page.getByRole('option', { name: /^进行中/ }));
  await until(async () => (await hint.count()) === 0, '状态改成进行中后还写着「创建后交给」');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
});

test(acc.case('D-2040', '状态下拉：没项目的任务和用 Default 的项目只列 Default 的状态；任务当前在 Default 外的状态仍显示并勾选'), async () => {
  const token = await login();
  const space = await createSpace(token);
  const ship = accName('ship');
  const named = await api('POST', `/team/v1/spaces/${space.id}/workflows`, {
    token, body: { name: accName('flow'), steps: [{ status_key: 'in_progress' }, { new_status: { name: ship } }] },
  });
  const shipKey = named.steps.find((s) => s.status_key.startsWith('acc_')).status_key;
  const loose = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token, body: { title: accName('loose'), status: 'in_progress' } });
  const kept = await api('POST', `/team/v1/spaces/${space.id}/projects`, { token, body: { title: accName('kept') } });
  await api('POST', `/team/v1/projects/${kept.id}/workflow`, { token, body: { workflow_id: named.id } });
  const shipped = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    token, body: { title: accName('shipped'), project_id: kept.id, status: shipKey },
  });
  await api('PATCH', `/team/v1/issues/${shipped.id}`, { token, body: { project_id: null } });

  await go(page, `#/team/${space.id}/issues/${loose.id}`);
  await press(page.getByRole('button', { name: /^进行中/ }).first());
  await page.getByRole('option', { name: /^进行中/ }).first().waitFor();
  assert.equal(await page.getByRole('option', { name: new RegExp(ship) }).count(), 0, '没项目的任务下拉里还有命名工作流的状态');
  await page.keyboard.press('Escape');

  await go(page, `#/team/${space.id}/issues/${shipped.id}`);
  await press(page.getByRole('button', { name: new RegExp(ship) }).first());
  await page.getByRole('option', { name: new RegExp(ship) }).first().waitFor();
  assert.equal(await page.getByRole('option', { name: /^进行中/ }).count(), 1, 'Default 的状态没列全');
  await page.keyboard.press('Escape');
});

test(acc.case('D-2041', '工作流权限：成员只能改删自己建的工作流；别人的工作流和默认工作流只读'), async () => {
  const me = await loginAs();
  const username = accName('tmp').replace(/-/g, '_');
  const created = await admin('admin_operator_create', { username, display_name: username, node_id: 'node_a' });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: username });
  });
  const owner = await loginAs(username, String(created.initial_password));
  const space = await createSpace(owner.token);
  await api('POST', `/team/v1/spaces/${space.id}/members`, { token: owner.token, body: { user_id: me.userId, role: 'member' } });
  const theirs = await api('POST', `/team/v1/spaces/${space.id}/workflows`, {
    token: owner.token, body: { name: accName('theirs'), steps: [{ status_key: 'in_progress' }] },
  });
  const mine = await api('POST', `/team/v1/spaces/${space.id}/workflows`, {
    token: me.token, body: { name: accName('mine'), steps: [{ status_key: 'in_progress' }] },
  });

  await go(page, `#/settings?space=${space.id}&team=workflows&workflow=${theirs.id}`);
  await page.getByRole('textbox', { name: '名称', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '删除', exact: true }).count(), 0, '成员能删别人的工作流');
  assert.equal(await page.getByRole('button', { name: '保存', exact: true }).count(), 0, '成员能改别人的工作流');

  await go(page, `#/settings?space=${space.id}&team=workflows&workflow=${mine.id}`);
  await page.getByRole('button', { name: '删除', exact: true }).waitFor();

  await go(page, `#/settings?space=${space.id}&team=workflows&workflow=${(await api('GET', `/team/v1/spaces/${space.id}/workflows`, { token: me.token })).workflows.find((w) => w.is_default).id}`);
  await page.getByRole('textbox', { name: '名称', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '删除', exact: true }).count(), 0, '成员能删默认工作流');
  assert.equal(await page.getByRole('button', { name: '保存', exact: true }).count(), 0, '成员能改默认工作流');
});

test(acc.case('D-2042', '看板列头「交给…」：成员改自己的工作流时，只有项目负责人才看到「只用于这个项目」'), async () => {
  const me = await loginAs();
  const username = accName('tmp').replace(/-/g, '_');
  const created = await admin('admin_operator_create', { username, display_name: username, node_id: 'node_a' });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: username });
  });
  const owner = await loginAs(username, String(created.initial_password));
  const space = await createSpace(owner.token);
  await api('POST', `/team/v1/spaces/${space.id}/members`, { token: owner.token, body: { user_id: me.userId, role: 'member' } });
  const first = await api('POST', `/team/v1/spaces/${space.id}/projects`, { token: owner.token, body: { title: accName('proj') } });
  const second = await api('POST', `/team/v1/spaces/${space.id}/projects`, { token: owner.token, body: { title: accName('proj') } });
  const flow = await api('POST', `/team/v1/spaces/${space.id}/workflows`, {
    token: me.token, body: { name: accName('flow'), steps: [{ status_key: 'in_progress' }, { status_key: 'in_review' }] },
  });
  for (const p of [first, second]) await api('POST', `/team/v1/projects/${p.id}/workflow`, { token: owner.token, body: { workflow_id: flow.id } });

  await openProject(space, first);
  const column = page.getByRole('region', { name: '进行中', exact: true });
  await column.locator('header').hover();
  await press(column.getByRole('button', { name: '交给…', exact: true }));
  await press(page.getByRole('radio', { name: /^交给成员/ }));
  await press(page.getByRole('button', { name: '选择成员', exact: true }));
  await press(page.getByRole('option', { name: '项目负责人', exact: true }));
  await page.getByText('这次修改用在哪？', { exact: true }).count().then((n) => assert.equal(n, 0, '非负责人看到了「这次修改用在哪？」'));
  await page.keyboard.press('Escape');

  await api('PATCH', `/team/v1/projects/${first.id}`, { token: owner.token, body: { lead_type: 'member', lead_id: me.userId } });
  await openProject(space, first);
  await column.locator('header').hover();
  await press(column.getByRole('button', { name: /^交给/ }).first());
  await press(page.getByRole('radio', { name: /^交给成员/ }));
  await press(page.getByRole('button', { name: '选择成员', exact: true }));
  await press(page.getByRole('option', { name: '项目负责人', exact: true }));
  await page.getByText('这次修改用在哪？', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
});

test(acc.case('D-2054', '成员用「研发交付」模板建工作流，空间里还没有 QA：提示写出「QA」、创建按钮不可点；管理员补上 QA 后可以创建'), async () => {
  const me = await loginAs();
  const username = accName('tmp').replace(/-/g, '_');
  const created = await admin('admin_operator_create', { username, display_name: username, node_id: 'node_a' });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: username });
  });
  const owner = await loginAs(username, String(created.initial_password));
  const space = await createSpace(owner.token);
  await api('POST', `/team/v1/spaces/${space.id}/members`, { token: owner.token, body: { user_id: me.userId, role: 'member' } });

  await openWorkflows(space, '&workflow=new&template=delivery');
  const notice = page.getByRole('alert').filter({ hasText: 'QA' });
  await until(async () => (await notice.count()) === 1, '成员建模板工作流时没有提示缺哪个状态');
  const create = page.getByRole('button', { name: '创建', exact: true });
  assert.equal(await create.isDisabled(), true, '缺状态时创建按钮还能点');

  await api('POST', `/team/v1/spaces/${space.id}/statuses`, { token: owner.token, body: { name: 'QA', category: 'started' } });
  await page.reload();
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor();
  await until(async () => (await page.getByRole('alert').filter({ hasText: 'QA' }).count()) === 0, '补上 QA 后提示还在');
  await until(async () => await create.isEnabled(), '补上 QA 后创建按钮仍不可点');
});

test(acc.case('D-2055', '没项目的任务右键「状态」：子菜单顶上写「默认工作流 状态 · 无项目」，只列 Default 的步骤，不列命名工作流独有的状态；任务已在别的状态上时仍列出它并勾着'), async () => {
  const token = await login();
  const space = await createSpace(token);
  const ship = accName('ship');
  const named = await api('POST', `/team/v1/spaces/${space.id}/workflows`, {
    token, body: { name: accName('flow'), steps: [{ status_key: 'in_progress' }, { new_status: { name: ship } }] },
  });
  const shipKey = named.steps.find((s) => s.status_key.startsWith('acc_')).status_key;
  const loose = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token, body: { title: accName('loose'), status: 'in_progress' } });

  await go(page, `#/team/${space.id}/issues`);
  const row = page.locator(`[data-issue-id="${loose.id}"]`).first();
  await row.click({ button: 'right' });
  const menu = page.getByRole('menu').last();
  await press(menu.getByRole('menuitem', { name: '状态', exact: true }));
  await page.getByText('默认工作流 状态 · 无项目', { exact: true }).waitFor();
  assert.equal(await page.getByRole('menuitem', { name: new RegExp(ship) }).count(), 0, '没项目的任务右键「状态」里还有命名工作流的状态');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  await api('PATCH', `/team/v1/issues/${loose.id}`, { token, body: { status: shipKey } });
  await go(page, `#/team/${space.id}/issues`);
  await page.locator(`[data-issue-id="${loose.id}"]`).first().click({ button: 'right' });
  await press(page.getByRole('menu').last().getByRole('menuitem', { name: '状态', exact: true }));
  const kept = page.getByRole('menuitem', { name: new RegExp(ship) });
  await kept.waitFor();
  assert.equal(await kept.locator('.lucide-check').count(), 1, '任务已在命名工作流的状态上，但下拉里没有勾着它');
});

test(acc.case('D-2060', '项目属性栏的工作流按钮只写名字，悬停提示是「名字 · N 步自动交接」；点开后工作流选项第二行写「N 个状态 · M 步自动交接」'), async () => {
  const token = await login();
  const space = await createSpace(token);
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { token, body: { title: accName('proj') } });
  const flow = await sharedFlow(token, space, [project], { in_review: { type: 'project_lead' } });
  await openProject(space, project);

  const trigger = page.getByRole('button', { name: '选择工作流', exact: true });
  await trigger.waitFor();
  assert.equal(await trigger.getAttribute('title'), `${flow.name} · 1 步自动交接`, '悬停提示没写交接数');
  assert.ok(!(await trigger.innerText()).includes('自动交接'), '触发器里还写着交接数，会抢名字的宽度');
  await press(trigger);
  const item = page.getByRole('menuitem').filter({ hasText: flow.name }).first();
  await item.waitFor();
  assert.match(await item.innerText(), /2 个状态 · 1 步自动交接/, '工作流选项第二行没写交接数');
  await page.keyboard.press('Escape');
});

test(acc.case('D-2263', '项目看板列压到最窄 220px、列头露出「交给…」时，「进行中」仍是一行，列头不超出列宽'), async () => {
  const token = await login();
  const space = await createSpace(token);
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { token, body: { title: accName('proj') } });
  await sharedFlow(token, space, [project]);
  await openProject(space, project);

  const column = page.getByRole('region', { name: '进行中', exact: true });
  await column.evaluate((el) => { el.style.maxWidth = '220px'; });
  const header = column.locator('header');
  await header.hover();
  await column.getByRole('button', { name: '交给…', exact: true }).waitFor();
  const m = await header.evaluate((el) => {
    const label = [...el.querySelectorAll('span')].find((x) => x.textContent === '进行中');
    return {
      labelHeight: label?.getBoundingClientRect().height ?? -1,
      lineHeight: parseFloat(getComputedStyle(el).lineHeight),
      scroll: el.scrollWidth,
      client: el.clientWidth,
    };
  });
  assert.ok(m.labelHeight > 0 && m.labelHeight <= m.lineHeight + 1, `「进行中」折行了：高 ${m.labelHeight}px，单行 ${m.lineHeight}px`);
  assert.ok(m.scroll <= m.client, `列头内容超出列宽：${m.scroll} > ${m.client}`);
});

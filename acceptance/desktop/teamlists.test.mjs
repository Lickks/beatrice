// Team · 列表页工具条与批量（照 Multica 项目 / 小队 / Skills / 自动化列表）：D-720 项目列表筛选、表头排序、列开关、卡片视图；
// D-721 项目批量置顶、批量删除；D-722 小队按队长筛选、按成员数排序、藏列；D-723 技能按使用状态筛选、批量挂到数字员工、批量删除；
// D-724 自动化范围、按模式筛选、批量暂停 / 恢复 / 删除；D-725 侧栏置顶项拖动排序并存到服务端。
// 团队空间、数字员工、项目、小队、技能、自动化都经控制面 /team/v1 对外接口准备，收尾删空间、删数字员工的 AI 账号。
import assert from 'node:assert/strict';

import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, TEAM_MODEL, test, USER } from './desktop.mjs';

let page;
let me;
const cleanups = [];

async function api(method, path, { token = me?.token, body } = {}) {
  const res = await fetch(`${CP_URL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error(`${method} ${path} 失败: ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
  return json.result;
}

async function newSpace() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

/** 空间里建数字员工（整个团队空间可用）；收尾在删空间之后删它的 AI 账号。 */
async function newEmployee(space) {
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  cleanups.unshift(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  return emp;
}

before(async () => {
  ({ page } = await app());
  const r = await api('POST', '/auth/login', { token: null, body: { username: USER, password: PASSWORD } });
  me = { token: String(r.node_token), userId: String(r.user.id) };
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

const row = (text) => page.getByRole('row').filter({ hasText: text });
/** 表格里按顺序的行，只留含 marks 里某个字串的（各行的名字） */
const order = async (marks) => (await page.getByRole('row').allInnerTexts())
  .map((text) => marks.find((m) => text.includes(m)))
  .filter(Boolean);

async function openFilter(dimension, option) {
  await press(page.getByRole('button', { name: '筛选', exact: true }));
  const panel = page.getByRole('dialog', { name: '筛选', exact: true });
  await press(panel.getByRole('button', { name: dimension, exact: true }));
  await press(page.getByRole('listbox', { name: dimension, exact: true }).getByRole('option', { name: new RegExp(option) }));
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
}

async function hideColumn(column) {
  await press(page.getByRole('button', { name: '显示', exact: true }));
  await press(page.getByRole('dialog', { name: '显示', exact: true }).getByRole('switch', { name: column, exact: true }));
  await page.keyboard.press('Escape');
}

async function confirmDelete() {
  const box = page.getByRole('alertdialog');
  await box.waitFor();
  await press(box.getByRole('button', { name: '删除', exact: true }));
  await box.waitFor({ state: 'detached' });
}

const batchBar = (count) => page.getByRole('toolbar', { name: `已选 ${count} 项`, exact: true });

test(acc.case('D-720', '项目列表：按状态筛选写「1 项筛选」、清除后回来；点表头「名称」按名称升序、再点降序；「显示」里关掉「进度」列；切成卡片视图，重进页面还是卡片'), async () => {
  const space = await newSpace();
  const base = accName('proj');
  const a = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: `${base}-a`, status: 'planned', priority: 'low' } });
  const b = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: `${base}-b`, status: 'in_progress', priority: 'high' } });
  await go(page, `#/team/${space.id}/projects`);
  await row(b.title).waitFor();
  await row(a.title).waitFor();

  await openFilter('状态', '计划中');
  await until(async () => (await row(b.title).count()) === 0, '按「计划中」筛选后进行中的项目还在');
  await seen(row(a.title), '按「计划中」筛选后计划中的项目不见了');
  await seen(page.getByText('1 项筛选', { exact: true }), '筛选按钮没写「1 项筛选」');
  await press(page.getByRole('button', { name: '清除筛选', exact: true }));
  await row(b.title).waitFor();

  await press(page.getByRole('columnheader', { name: '名称' }).getByRole('button'));
  await until(async () => (await order([a.title, b.title])).join() === [a.title, b.title].join(), '点「名称」表头后没按名称升序');
  await press(page.getByRole('columnheader', { name: '名称' }).getByRole('button'));
  await until(async () => (await order([a.title, b.title])).join() === [b.title, a.title].join(), '再点「名称」表头没换成降序');

  await seen(page.getByRole('columnheader', { name: '进度', exact: true }), '默认就没有「进度」列');
  await hideColumn('进度');
  await until(async () => (await page.getByRole('columnheader', { name: '进度', exact: true }).count()) === 0, '关掉「进度」后列还在');

  await press(page.getByRole('button', { name: '视图', exact: true }));
  await press(page.getByRole('option', { name: '卡片', exact: true }));
  await until(async () => (await page.getByTestId('project-card').count()) === 2, '切到卡片视图后不是两张卡片');
  assert.equal(await page.getByRole('table').count(), 0, '卡片视图还有表格');
  await go(page, `#/team/${space.id}/issues`);
  await go(page, `#/team/${space.id}/projects`);
  await until(async () => (await page.getByTestId('project-card').count()) === 2, '重进项目页没记住卡片视图');
  await press(page.getByTestId('project-card').filter({ hasText: a.title }));
  await until(async () => (await page.evaluate(() => location.hash)).endsWith(`/projects/${a.id}`), '点卡片没进项目详情');
});

test(acc.case('D-721', '项目列表勾选两个项目 → 底部「已选 2 项」；点「置顶」→ 侧栏「置顶」里出现这两个；再勾两个点「删除」并确认 → 两行都没了，服务端也删了'), async () => {
  const space = await newSpace();
  const base = accName('proj');
  const titles = [`${base}-a`, `${base}-b`];
  for (const title of titles) await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title } });
  await go(page, `#/team/${space.id}/projects`);
  for (const title of titles) await page.getByRole('checkbox', { name: `选中 ${title}`, exact: true }).check();
  await press(batchBar(2).getByRole('button', { name: '置顶', exact: true }));
  const nav = page.getByRole('complementary', { name: '团队导航' });
  for (const title of titles) await nav.getByRole('link', { name: title }).waitFor();
  await batchBar(2).waitFor({ state: 'detached' });

  for (const title of titles) await page.getByRole('checkbox', { name: `选中 ${title}`, exact: true }).check();
  await press(batchBar(2).getByRole('button', { name: '删除', exact: true }));
  await confirmDelete();
  for (const title of titles) await row(title).waitFor({ state: 'detached' });
  await until(async () => (await api('GET', `/team/v1/spaces/${space.id}/projects`)).length === 0, '批量删除后服务端还有项目');
});

test(acc.case('D-722', '小队列表：按队长筛选只剩他带的小队；点表头「成员」按人数从多到少、再点从少到多；「显示」里关掉「创建者」列'), async () => {
  const space = await newSpace();
  const lead1 = await newEmployee(space);
  const lead2 = await newEmployee(space);
  const small = await api('POST', `/team/v1/spaces/${space.id}/squads`, { body: { name: accName('squad'), leader_id: lead1.id } });
  const big = await api('POST', `/team/v1/spaces/${space.id}/squads`, { body: { name: accName('squad'), leader_id: lead2.id } });
  await api('POST', `/team/v1/squads/${big.id}/members`, { body: { member_type: 'employee', member_id: lead1.id, role: '' } });
  await go(page, `#/team/${space.id}/squads`);
  await row(small.name).waitFor();
  await row(big.name).waitFor();

  await openFilter('队长', lead2.name);
  await until(async () => (await row(small.name).count()) === 0, `按队长 ${lead2.name} 筛选后别的小队还在`);
  await seen(row(big.name), '按队长筛选后他带的小队不见了');
  await press(page.getByRole('button', { name: '清除筛选', exact: true }));
  await row(small.name).waitFor();

  const names = [small.name, big.name];
  await press(page.getByRole('columnheader', { name: '成员' }).getByRole('button'));
  await until(async () => (await order(names)).join() === [big.name, small.name].join(), '点「成员」表头后没按人数从多到少');
  await press(page.getByRole('columnheader', { name: '成员' }).getByRole('button'));
  await until(async () => (await order(names)).join() === [small.name, big.name].join(), '再点「成员」表头没换成从少到多');

  await seen(page.getByRole('columnheader', { name: '创建者', exact: true }), '默认就没有「创建者」列');
  await hideColumn('创建者');
  await until(async () => (await page.getByRole('columnheader', { name: '创建者', exact: true }).count()) === 0, '关掉「创建者」后列还在');
});

test(acc.case('D-723', '技能列表：按「未使用」筛选只剩没挂的；勾两个点「挂到数字员工」选一名 → 他两个都挂上；再勾两个点「删除」并确认 → 两行都没了'), async () => {
  const space = await newSpace();
  const emp = await newEmployee(space);
  const used = await api('POST', `/team/v1/spaces/${space.id}/skills`, { body: { name: accName('skill'), content: '# acc' } });
  const unused = await api('POST', `/team/v1/spaces/${space.id}/skills`, { body: { name: accName('skill'), content: '# acc' } });
  await api('POST', `/team/v1/employees/${emp.id}/skills/add`, { body: { skill_ids: [used.id] } });
  await go(page, `#/team/${space.id}/skills`);
  await row(used.name).waitFor();

  await openFilter('使用状态', '未使用');
  await until(async () => (await row(used.name).count()) === 0, '按「未使用」筛选后挂了的技能还在');
  await seen(row(unused.name), '按「未使用」筛选后没挂的技能不见了');
  await press(page.getByRole('button', { name: '清除筛选', exact: true }));
  await row(used.name).waitFor();

  for (const s of [used, unused]) await page.getByRole('checkbox', { name: `选择 ${s.name}`, exact: true }).check();
  await press(batchBar(2).getByRole('button', { name: '挂到数字员工', exact: true }));
  await press(page.getByRole('listbox', { name: '挂到数字员工', exact: true }).getByRole('option', { name: new RegExp(emp.name) }));
  await until(async () => {
    const skills = await api('GET', `/team/v1/employees/${emp.id}/skills`);
    return [used.id, unused.id].every((id) => skills.some((s) => s.id === id));
  }, '批量挂到数字员工后他没有两个技能都挂上');
  await seen(row(unused.name).getByText(emp.name, { exact: true }), '挂上后「数字员工」列没写他的名字');

  await press(batchBar(2).getByRole('button', { name: '删除', exact: true }));
  await confirmDelete();
  for (const s of [used, unused]) await row(s.name).waitFor({ state: 'detached' });
  await until(async () => (await api('GET', `/team/v1/spaces/${space.id}/skills`)).length === 0, '批量删除后服务端还有技能');
});

test(acc.case('D-724', '自动化列表：「已暂停 1」只剩暂停的；按模式「仅运行」筛选；全选后「暂停」→ 都暂停，「恢复」→ 都启用，「删除」并确认 → 列表空了'), async () => {
  const space = await newSpace();
  const emp = await newEmployee(space);
  const make = (title, mode) => api('POST', `/team/v1/spaces/${space.id}/autopilots`, {
    body: { title, description: 'acc：验收用例，什么都不用做。', assignee_type: 'employee', assignee_id: emp.id, execution_mode: mode,
      triggers: [{ kind: 'schedule', cron_expression: '0 9 1 1 *', timezone: 'Asia/Shanghai' }] },
  });
  const run = await make(accName('ap'), 'run_only');
  const issue = await make(accName('ap'), 'create_issue');
  await api('PATCH', `/team/v1/autopilots/${issue.id}`, { body: { status: 'paused' } });
  await go(page, `#/team/${space.id}/autopilots`);
  await row(run.title).waitFor();

  await press(page.getByRole('radio', { name: '已暂停 1', exact: true }));
  await until(async () => (await row(run.title).count()) === 0, '「已暂停」里还有启用的自动化');
  await seen(row(issue.title), '「已暂停」里没有暂停的那条');
  await press(page.getByRole('radio', { name: '全部 2', exact: true }));
  await row(run.title).waitFor();

  await openFilter('模式', '仅运行');
  await until(async () => (await row(issue.title).count()) === 0, '按「仅运行」筛选后创建任务的那条还在');
  await press(page.getByRole('button', { name: '清除筛选', exact: true }));
  await row(issue.title).waitFor();

  const statuses = async () => (await api('GET', `/team/v1/spaces/${space.id}/autopilots`)).map((a) => a.status).sort().join();
  await page.getByRole('checkbox', { name: '全选', exact: true }).check();
  await press(batchBar(2).getByRole('button', { name: '暂停', exact: true }));
  await until(async () => (await statuses()) === 'paused,paused', '批量暂停后不是两条都暂停');
  await press(batchBar(2).getByRole('button', { name: '恢复', exact: true }));
  await until(async () => (await statuses()) === 'active,active', '批量恢复后不是两条都启用');
  await press(batchBar(2).getByRole('button', { name: '删除', exact: true }));
  await confirmDelete();
  await until(async () => (await api('GET', `/team/v1/spaces/${space.id}/autopilots`)).length === 0, '批量删除后服务端还有自动化');
  await page.getByText('还没有自动化', { exact: true }).waitFor();
});

test(acc.case('D-725', '侧栏「置顶」里有两个置顶的项目：按住第二个拖到第一个上面松手 → 顺序换过来；服务端置顶顺序也换了，切到别的页面再回来还是新顺序'), async () => {
  const space = await newSpace();
  const base = accName('proj');
  const first = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: `${base}-first` } });
  const second = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: `${base}-second` } });
  for (const p of [first, second]) await api('POST', `/team/v1/spaces/${space.id}/pins`, { body: { item_type: 'project', item_id: p.id } });
  await go(page, `#/team/${space.id}/issues`);
  const nav = page.getByRole('complementary', { name: '团队导航' });
  const pinned = async () => (await nav.getByRole('link').allInnerTexts()).map((t) => t.trim()).filter((t) => t === first.title || t === second.title);
  await until(async () => (await pinned()).join() === [first.title, second.title].join(), '侧栏置顶顺序不是建的顺序');

  const from = await nav.getByRole('link', { name: second.title }).boundingBox();
  const to = await nav.getByRole('link', { name: first.title }).boundingBox();
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2 - 6, { steps: 3 });
  await page.mouse.move(to.x + to.width / 2, to.y + 2, { steps: 10 });
  await page.mouse.up();
  await until(async () => (await pinned()).join() === [second.title, first.title].join(), '拖完侧栏置顶顺序没换');
  await until(async () => (await api('GET', `/team/v1/spaces/${space.id}/pins`)).map((p) => p.item_id).join() === [second.id, first.id].join(),
    '拖完服务端的置顶顺序没换');
  // 拖完松手不算点击，不进项目
  assert.ok((await page.evaluate(() => location.hash)).endsWith('/issues'), '拖完松手进了项目详情');

  await go(page, `#/team/${space.id}/projects`);
  await go(page, `#/team/${space.id}/issues`);
  await until(async () => (await pinned()).join() === [second.title, first.title].join(), '换页回来侧栏置顶又变回旧顺序');
});

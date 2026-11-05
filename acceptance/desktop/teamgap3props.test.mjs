// Team · 补齐 Multica 第三轮 · 任务详情属性栏与员工资料卡（桌面）：D-1240 只摆有值的属性、其余收进「添加字段」；D-1241 选择器方向键 + 回车；
// D-1242 选择器拼音搜索；D-1243 数字员工头像悬停资料卡、点「详情 →」进员工页；D-2083 资料卡底部「设置」直达设置页签。
// 团队空间、任务、数字员工经控制面 /team/v1 对外接口准备，收尾删团队空间和数字员工的 AI 账号。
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

async function login(username, password) {
  const r = await api('POST', '/auth/login', { token: null, body: { username, password } });
  return { token: String(r.node_token), userId: String(r.user.id) };
}

async function createSpace() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

/** 数字员工：Access 整个团队空间；收尾删它的 AI 账号和节点数据（删空间在它之后跑）。 */
async function createEmployee(space, name = accName('emp')) {
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name, engine: 'claude', model: TEAM_MODEL, access: 'space', instructions: '只回复 OK，不做别的。' },
  });
  cleanups.unshift(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  return emp;
}

const createIssue = (space, body = {}) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });

async function until(pred, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(300);
  }
  assert.fail(label);
}

before(async () => {
  ({ page } = await app());
  me = await login(USER, PASSWORD);
});
after(async () => {
  const errors = [];
  for (const fn of cleanups) {
    try {
      await fn();
    } catch (error) {
      errors.push(error);
    }
  }
  try {
    if (page) await go(page, '#/cc-agent');
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾失败');
});

const getIssue = (issue) => api('GET', `/team/v1/issues/${issue.id}`);
const openIssue = async (space, issue) => {
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
};
const propsOf = () => page.getByRole('region', { name: '属性', exact: true });
const addField = async (name) => {
  await press(propsOf().getByRole('button', { name: '添加字段', exact: true }));
  await press(page.getByRole('menuitem', { name, exact: true }));
};

test(acc.case('D-1240', '任务详情属性栏只摆有值的属性，没值的收进「添加字段」，点出来后可以直接编辑'), async () => {
  const space = await createSpace();
  const prop = await api('POST', `/team/v1/spaces/${space.id}/properties`, { body: { name: 'acc-备注', type: 'text' } });
  const issue = await createIssue(space);
  await openIssue(space, issue);

  const props = propsOf();
  for (const core of ['状态', '负责人', '项目', '所属目标']) await seen(props.getByText(core, { exact: true }), `没有值时也该常显「${core}」`);
  for (const optional of ['优先级', '开始日期', '截止日期', '标签', 'acc-备注']) {
    assert.equal(await props.getByText(optional, { exact: true }).count(), 0, `没有值的「${optional}」不该摆在属性栏里`);
  }
  await press(props.getByRole('button', { name: '添加字段', exact: true }));
  const names = await page.getByRole('menuitem').allInnerTexts();
  assert.deepEqual(names.map((n) => n.trim()), ['优先级', '开始日期', '截止日期', '标签', 'acc-备注'], `「添加字段」菜单列的不对：${names}`);
  await press(page.getByRole('menuitem', { name: '截止日期', exact: true }));
  await seen(props.getByText('截止日期', { exact: true }), '点了「截止日期」属性栏没有多出这一行');
  await props.getByRole('button', { name: '截止日期', exact: true }).waitFor();
  assert.equal(await props.getByText('开始日期', { exact: true }).count(), 0, '没点的「开始日期」也跟着出来了');

  // 日历浮层已直接弹开，从当前月翻到 2026-12 再点 31 号
  await page.locator('[data-date-picker]').waitFor();
  const now = new Date();
  const gap = (2026 - now.getFullYear()) * 12 + (11 - now.getMonth());
  for (let i = 0; i < Math.abs(gap); i += 1) await press(page.getByRole('button', { name: gap > 0 ? '下个月' : '上个月', exact: true }));
  await press(page.locator('[data-date="2026-12-31"]'));
  await until(async () => (await getIssue(issue)).due_date?.startsWith('2026-12-31'), '填的截止日期没存到服务端');
  // 有值了，重新打开任务它还在，「添加字段」里不再列它
  await openIssue(space, issue);
  await seen(propsOf().getByText('截止日期', { exact: true }), '有截止日期的任务重新打开后属性栏里没有它');
  await press(propsOf().getByRole('button', { name: '添加字段', exact: true }));
  assert.equal(await page.getByRole('menuitem', { name: '截止日期', exact: true }).count(), 0, '已有值的「截止日期」还在「添加字段」里');
  await page.keyboard.press('Escape');

  // 自定义属性同理：从菜单点出来，输入后存进服务端
  await addField('acc-备注');
  const note = page.getByRole('textbox', { name: 'acc-备注', exact: true });
  await note.fill('第一条备注');
  await note.press('Enter');
  await until(async () => (await getIssue(issue)).properties?.[prop.id] === '第一条备注', '自定义属性的值没存到服务端');
});

test(acc.case('D-1241', '选择器里用方向键移动高亮、回车选中'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  await openIssue(space, issue);

  await addField('优先级');
  // 从「添加字段」点出来时选项已经弹开，不再点一次：↓ 两下高亮「高」，回车选中
  await page.getByRole('option', { name: '紧急', exact: true }).waitFor();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  const lit = await page.getByRole('option', { name: '高', exact: true }).getAttribute('data-highlighted');
  assert.notEqual(lit, null, '按两次 ↓ 后「高」没有高亮');
  await page.keyboard.press('Enter');
  await until(async () => (await getIssue(issue)).priority === 'high', '回车没有选中高亮的「高」');

  // 到顶再按 ↑ 回到最后一项，回车选中「无优先级」
  await press(propsOf().getByRole('button', { name: '高', exact: true }));
  await page.getByRole('option', { name: '紧急', exact: true }).waitFor();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await until(async () => (await getIssue(issue)).priority === 'none', '↑ 循环到最后一项后回车没有选中「无优先级」');
});

test(acc.case('D-1242', '选择器里输入拼音（全拼、首字母）能找到中文名字的数字员工'), async () => {
  const space = await createSpace();
  // 拼音是从名字开头往后匹配的，所以带 acc- 前缀的名字要连前缀一起输入
  const tail = accName('x').slice(-8);
  const zs = await createEmployee(space, `acc-张三-${tail}`);
  const ls = await createEmployee(space, `acc-李四-${tail}`);
  const issue = await createIssue(space);
  await openIssue(space, issue);

  await press(propsOf().getByRole('button', { name: '负责人', exact: true }));
  const search = page.getByPlaceholder('搜索…');
  const option = (emp) => page.getByRole('option', { name: new RegExp(emp.name) });
  await option(zs).waitFor();
  await option(ls).waitFor();

  await search.fill('acc-zhangsan');
  await option(zs).waitFor();
  await option(ls).waitFor({ state: 'detached' });

  await search.fill('acc-zs');
  await option(zs).waitFor();
  await option(ls).waitFor({ state: 'detached' });

  await search.fill('acc-lisi');
  await option(ls).waitFor();
  await option(zs).waitFor({ state: 'detached' });
  await page.keyboard.press('Escape');
});

test(acc.case('D-1243', '数字员工头像悬停约半秒弹资料卡：名字、引擎 · 模型、负载、所有者；点卡片上的「详情 →」进员工页'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  // 放进积压，免得一创建就开跑
  const issue = await createIssue(space, { status: 'backlog', assignee_type: 'employee', assignee_id: emp.id });
  await openIssue(space, issue);

  const face = propsOf().locator(`[data-employee-link="${emp.id}"]`);
  await face.waitFor();
  await face.hover();
  const card = page.locator('[data-hover-card="employee"]');
  await seen(card, '头像上悬停后没有弹出员工资料卡', 3_000);
  await seen(card.getByText(emp.name, { exact: true }), '资料卡里没有员工名字');
  await seen(card.getByText(`Claude Code · ${TEAM_MODEL}`, { exact: true }), '资料卡里没有写「引擎 · 模型」');
  await seen(card.getByText('所有者', { exact: true }), '资料卡里没有所有者');
  await seen(card.getByText(/^(空闲|工作中 \d+|排队中 \d+)$/), '资料卡里没有工作负载');
  assert.equal(await card.getByText('在线', { exact: true }).count(), 0, '资料卡里还写着「在线」');
  assert.equal(await card.getByText('运行时', { exact: true }).count(), 0, '资料卡里还写着「运行时」');

  await card.getByRole('button', { name: '详情 →', exact: true }).hover();
  await press(card.getByRole('button', { name: '详情 →', exact: true }));
  await until(async () => (await page.evaluate(() => location.hash)).endsWith(`/team/${space.id}/employees/${emp.id}`), '点「详情 →」没有进到数字员工详情');
});

test(acc.case('D-2061', '属性栏项目选择器：长项目名在下拉里完整换行显示；触发器上的名字被截断时悬停提示是全名，没截断的短名没有提示'), async () => {
  const space = await createSpace();
  const longName = `${accName('proj')}-${'很长的项目名字'.repeat(8)}`;
  const shortName = accName('短');
  const longProject = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: longName } });
  const shortProject = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: shortName } });
  const withLong = await createIssue(space, { project_id: longProject.id });
  const withShort = await createIssue(space, { project_id: shortProject.id });

  await openIssue(space, withLong);
  const trigger = propsOf().getByRole('button', { name: longName, exact: true });
  await trigger.hover();
  await until(async () => (await trigger.getAttribute('title')) === longName, '截断的长项目名悬停没有全名提示');
  await press(trigger);
  const option = page.getByRole('option', { name: longName, exact: true });
  await option.waitFor();
  const wrapped = option.locator('.break-words');
  assert.equal(await wrapped.evaluate((el) => el.scrollWidth <= el.clientWidth), true, '下拉里的长项目名被截断了，应该换行');
  await page.keyboard.press('Escape');

  await openIssue(space, withShort);
  const short = propsOf().getByRole('button', { name: shortName, exact: true });
  await short.hover();
  assert.ok(!(await short.getAttribute('title')), '没截断的短项目名不该有悬停提示');
});

test(acc.case('D-2083', '我能管的数字员工，头像悬停资料卡底部有「设置」，点了进它详情的「设置」页签'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const issue = await createIssue(space, { status: 'backlog', assignee_type: 'employee', assignee_id: emp.id });
  await openIssue(space, issue);
  const face = propsOf().locator(`[data-employee-link="${emp.id}"]`);
  await face.waitFor();
  await face.hover();
  const card = page.locator('[data-hover-card="employee"]');
  await seen(card, '头像上悬停后没有弹出员工资料卡', 3_000);
  await press(card.getByRole('button', { name: '设置', exact: true }));
  await until(async () => (await page.evaluate(() => location.hash)).includes(`/team/${space.id}/employees/${emp.id}`), '点「设置」没有进到数字员工详情');
  await until(async () => (await page.getByRole('tab', { name: '设置', exact: true }).getAttribute('aria-selected')) === 'true', '进去后不是「设置」页签');
});

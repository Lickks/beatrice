// Team · 右键菜单（桌面）：D-456（任务的列表行、看板卡片、甘特图、子任务右键）、D-457（任务详情「…」是同一份菜单）、
// D-458（对话、项目、数字员工列表右键弹「…」那份菜单）、D-459（评论、设置里的标签右键）。
// D-2115 「负责人」子菜单键盘打开时焦点在搜索框，鼠标打开不抢焦点。
// 团队空间、数字员工、任务、对话、项目、评论、标签经控制面对外接口准备；收尾删团队空间和数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, TEAM_MODEL, test, USER } from './desktop.mjs';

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

/** 数字员工：收尾删它的 AI 账号和节点数据（删空间在它之后跑）。 */
async function createEmployee(space) {
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', instructions: '只回复 OK，不做别的。' },
  });
  cleanups.unshift(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  return emp;
}

const createIssue = (space, body) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });
const getIssue = (issue) => api('GET', `/team/v1/issues/${issue.id}`);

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

async function chooseMode(name) {
  await page.getByRole('button', { name: /^视图：/ }).click();
  await press(page.getByRole('menuitemradio', { name, exact: true }));
}

/** 右键打开菜单，返回菜单 */
async function rightClick(locator) {
  await locator.click({ button: 'right' });
  const menu = page.getByRole('menu').last();
  await menu.waitFor();
  // 菜单要真的出现在窗口里（锚点量不到时它停在窗口外，DOM 里却在）
  const box = await menu.boundingBox();
  const view = page.viewportSize() ?? (await page.evaluate(() => ({ width: innerWidth, height: innerHeight })));
  assert.ok(box && box.y >= 0 && box.x >= 0 && box.y + box.height <= view.height + 1, `右键菜单不在窗口里：${JSON.stringify(box)}`);
  return menu;
}
const itemsOf = async (menu) => (await menu.getByRole('menuitem').allInnerTexts()).map((s) => s.trim());
async function closeMenu() {
  await page.keyboard.press('Escape');
  await page.getByRole('menu').waitFor({ state: 'detached' });
}

const ISSUE_MENU = ['重命名任务', '状态', '优先级', '负责人', '开始日期', '截止日期', '置顶', '创建子任务', '关系', '删除任务'];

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

test(acc.case('D-456', '任务的看板卡片、列表行、甘特图、子任务行右键弹任务菜单：重命名、改优先级、改状态都写到服务端'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { status: 'todo' });
  const child = await createIssue(space, { status: 'todo', parent_id: issue.id });
  await go(page, `#/team/${space.id}/issues`);

  // 看板卡片：重命名
  let menu = await rightClick(page.locator(`[data-issue-id="${issue.id}"]`).first());
  assert.deepEqual(await itemsOf(menu), ISSUE_MENU, '看板卡片的右键菜单项不对');
  await press(menu.getByRole('menuitem', { name: '重命名任务', exact: true }));
  const title = accName('renamed');
  const dialog = page.getByRole('dialog', { name: '重命名任务' });
  await dialog.getByRole('textbox', { name: '标题', exact: true }).fill(title);
  await page.keyboard.press('Enter');
  await dialog.waitFor({ state: 'detached' });
  await until(async () => (await getIssue(issue)).title === title, '右键重命名后服务端标题没变');

  // 列表行：优先级 ▸ 高
  await chooseMode('列表');
  menu = await rightClick(page.locator(`[role="listitem"][data-issue-id="${issue.id}"]`));
  await press(menu.getByRole('menuitem', { name: '优先级', exact: true }));
  await press(page.getByRole('menuitem', { name: '高', exact: true }));
  await until(async () => (await getIssue(issue)).priority === 'high', '右键改优先级后服务端没变成「高」');

  // 甘特图：没排期的任务在下面的列表里，也能右键
  await chooseMode('甘特');
  menu = await rightClick(page.locator(`[data-issue-id="${issue.id}"]`).first());
  assert.deepEqual(await itemsOf(menu), ISSUE_MENU, '甘特图里的右键菜单项不对');
  await closeMenu();

  // 子任务行：状态 ▸ 进行中
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  const sub = page.getByRole('region', { name: '子任务' }).locator(`[data-issue-id="${child.id}"]`);
  menu = await rightClick(sub);
  await press(menu.getByRole('menuitem', { name: '状态', exact: true }));
  await press(page.getByRole('menuitem', { name: '进行中', exact: true }));
  await until(async () => (await getIssue(child)).status === 'in_progress', '子任务右键改状态后服务端没变成「进行中」');
});

test(acc.case('D-457', '任务详情右上「…」是同一份任务菜单：关系 ▸ 设置父任务、移除父任务'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { status: 'todo' });
  const parent = await createIssue(space, { status: 'todo' });
  await go(page, `#/team/${space.id}/issues/${issue.id}`);

  const more = page.getByRole('button', { name: '更多操作', exact: true });
  await press(more);
  let menu = page.getByRole('menu').last();
  assert.deepEqual(await itemsOf(menu), ISSUE_MENU, '详情页「…」菜单项不对');
  await press(menu.getByRole('menuitem', { name: '关系', exact: true }));
  await press(page.getByRole('menuitem', { name: '设置父任务…', exact: true }));
  const dialog = page.getByRole('dialog', { name: '设置父任务…' });
  await dialog.getByRole('textbox', { name: '按编号或标题搜索任务' }).fill(parent.identifier);
  await press(dialog.getByRole('option').filter({ hasText: parent.identifier }));
  await until(async () => (await getIssue(issue)).parent_id === parent.id, '设置父任务后服务端没挂上');

  await press(more);
  menu = page.getByRole('menu').last();
  await press(menu.getByRole('menuitem', { name: '关系', exact: true }));
  await press(page.getByRole('menuitem', { name: '移除父任务', exact: true }));
  await until(async () => (await getIssue(issue)).parent_id === null, '移除父任务后服务端还挂着');
});

test(acc.case('D-458', '对话、项目、数字员工列表右键弹的就是「…」那份菜单'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const chat = await api('POST', `/team/v1/spaces/${space.id}/chats`, { body: { employee_id: emp.id, title: accName('chat') } });
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });

  await go(page, `#/team/${space.id}/chat`);
  let menu = await rightClick(page.locator(`[data-chat-id="${chat.id}"]`));
  assert.deepEqual(await itemsOf(menu), ['置顶', '重命名', '归档', '删除'], '对话列表的右键菜单项不对');
  await press(menu.getByRole('menuitem', { name: '置顶', exact: true }));
  await until(async () => {
    const chats = await api('GET', `/team/v1/spaces/${space.id}/chats?status=all`);
    return chats.find((c) => c.id === chat.id)?.pinned === true;
  }, '右键置顶对话后服务端没置顶');

  await go(page, `#/team/${space.id}/projects`);
  menu = await rightClick(page.getByRole('cell').filter({ hasText: project.title }).first());
  assert.deepEqual(await itemsOf(menu), ['重命名项目', '置顶项目', '删除项目'], '项目列表的右键菜单项不对');
  await closeMenu();
  assert.match(await page.evaluate(() => location.hash), /\/projects$/, '右键项目行不该进到项目详情');

  await go(page, `#/team/${space.id}/employees`);
  menu = await rightClick(page.getByRole('row').filter({ hasText: emp.name }));
  assert.deepEqual(await itemsOf(menu), ['编辑', '复制', '归档', '删除'], '数字员工列表的右键菜单项不对');
  await closeMenu();
});

test(acc.case('D-459', '评论和设置里的标签行右键弹「…」那份菜单：右键解决讨论写到服务端'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { status: 'todo' });
  const text = `acc 右键评论 ${Date.now()}`;
  const comment = await api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content: text } });
  const label = await api('POST', `/team/v1/spaces/${space.id}/labels`, { body: { name: accName('label'), color: '#3b82f6' } });

  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  let menu = await rightClick(page.locator(`[data-comment-id="${comment.id}"]`).getByText(text));
  assert.deepEqual(await itemsOf(menu), ['解决讨论', '编辑', '复制', '从这条评论创建子任务', '删除'], '评论的右键菜单项不对');
  await press(menu.getByRole('menuitem', { name: '解决讨论', exact: true }));
  await until(async () => {
    const { entries } = await api('GET', `/team/v1/issues/${issue.id}/timeline`);
    return entries.find((e) => e.id === comment.id)?.resolved_at;
  }, '右键解决讨论后服务端没标已解决');

  await go(page, `#/settings?space=${space.id}&team=labels`);
  menu = await rightClick(page.getByRole('row').filter({ hasText: label.name }));
  assert.deepEqual(await itemsOf(menu), ['编辑', '删除'], '标签行的右键菜单项不对');
  await closeMenu();
});

test(acc.case('D-2056', '任务右键菜单顶层有「创建子任务」，不在「关系」里；点它 → 新建任务弹窗打开，父任务是这条任务'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { status: 'todo' });
  await go(page, `#/team/${space.id}/issues`);
  const menu = await rightClick(page.locator(`[data-issue-id="${issue.id}"]`).first());
  assert.ok(await menu.getByRole('menuitem', { name: '创建子任务', exact: true }).isVisible(), '菜单顶层没有「创建子任务」');
  await press(menu.getByRole('menuitem', { name: '创建子任务', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建任务' });
  await dialog.waitFor();
  await dialog.getByRole('button', { name: new RegExp(issue.identifier) }).first().waitFor();
});

test(acc.case('D-2057', '任务右键菜单「负责人」悬停展开成子菜单：顶上有搜索框，搜 acc- 名字选中数字员工 → 确认指派 → 服务端负责人是它；再选「无负责人」→ 服务端负责人清空'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const issue = await createIssue(space, { status: 'todo' });
  await go(page, `#/team/${space.id}/issues`);
  let menu = await rightClick(page.locator(`[data-issue-id="${issue.id}"]`).first());
  await press(menu.getByRole('menuitem', { name: '负责人', exact: true }));
  const search = page.getByPlaceholder('搜索…', { exact: true });
  await search.waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0, '负责人弹出了对话框，没有收进子菜单');
  await search.fill(emp.name);
  await press(page.getByRole('menuitem').filter({ hasText: emp.name }).first());
  const confirm = page.getByRole('dialog').filter({ hasText: '确认指派？' });
  await confirm.waitFor();
  await press(confirm.getByRole('button', { name: '确认指派', exact: true }));
  await until(async () => (await getIssue(issue)).assignee_id === emp.id, '选了数字员工后服务端负责人没变');

  menu = await rightClick(page.locator(`[data-issue-id="${issue.id}"]`).first());
  await press(menu.getByRole('menuitem', { name: '负责人', exact: true }));
  await press(page.getByRole('menuitem', { name: '无负责人', exact: true }));
  await until(async () => !(await getIssue(issue)).assignee_id, '选「无负责人」后服务端负责人没清空');
});

test(acc.case('D-2115', '任务右键菜单「负责人」：鼠标点开不抢焦点；键盘 → 打开时焦点在搜索框，直接打字就是在搜'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const issue = await createIssue(space, { status: 'todo' });
  await go(page, `#/team/${space.id}/issues`);
  const search = page.getByPlaceholder('搜索…', { exact: true });
  const searchFocused = () => search.evaluate((el) => el === document.activeElement);

  let menu = await rightClick(page.locator(`[data-issue-id="${issue.id}"]`).first());
  await press(menu.getByRole('menuitem', { name: '负责人', exact: true }));
  await search.waitFor();
  assert.equal(await searchFocused(), false, '鼠标打开负责人子菜单时焦点被抢进了搜索框');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  menu = await rightClick(page.locator(`[data-issue-id="${issue.id}"]`).first());
  await menu.getByRole('menuitem', { name: '负责人', exact: true }).hover();
  await page.keyboard.press('ArrowRight');
  await search.waitFor();
  await until(searchFocused, '键盘打开负责人子菜单后焦点不在搜索框');
  await page.keyboard.type(emp.name);
  assert.equal(await search.inputValue(), emp.name, '打的字没进搜索框');
  await page.getByRole('menuitem').filter({ hasText: emp.name }).first().waitFor();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
});

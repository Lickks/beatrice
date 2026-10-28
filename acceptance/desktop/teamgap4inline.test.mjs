// Team · 就地编辑（桌面，体验对齐 Multica 第四轮）：D-1500 ~ D-1510。
// 表格单元格原地改、行内改名和加子任务、整行 / 分组行可点、Shift 连选、列表组头整组全选和折叠记忆、
// 我的任务和成员详情的「+」预填状态、项目列表和卡片上直接改状态 / 优先级 / 负责人。
// 团队空间、项目、标签、任务经控制面对外接口准备；收尾删团队空间。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, press, test, USER } from './desktop.mjs';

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

const viewMenu = () => page.getByRole('button', { name: /^视图：/ });
async function chooseMode(name) {
  await viewMenu().click(); // radix 菜单用真实点击打开
  await press(page.getByRole('menuitemradio', { name, exact: true }));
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

const createDialog = () => page.getByRole('dialog', { name: '新建任务' });
const findIssues = async (space, q) => (await api('GET', `/team/v1/spaces/${space.id}/issues?q=${encodeURIComponent(q)}`)).issues;
const createLabel = (space, name) => api('POST', `/team/v1/spaces/${space.id}/labels`, { body: { name, color: '#3b82f6' } });
const createProject = (space, body = {}) => api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj'), ...body } });
const getProject = (project) => api('GET', `/team/v1/projects/${project.id}`);
const bar = () => page.getByRole('toolbar', { name: '批量操作' });

async function createViaDialog(space) {
  const title = accName('issue');
  await createDialog().getByLabel('标题', { exact: true }).fill(title);
  await press(createDialog().getByRole('button', { name: '创建任务', exact: true }));
  await createDialog().waitFor({ state: 'detached' });
  return (await until(async () => {
    const list = await findIssues(space, title);
    return list.length && list;
  }, `任务「${title}」没建出来`))[0];
}

test(acc.case('D-1500', '表格里直接改单元格：标签选一个、截止日期填一天，服务端当场变，不会打开任务详情'), async () => {
  const space = await createSpace();
  const label = await createLabel(space, accName('label'));
  const issue = await createIssue(space, {});
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('表格');
  const row = page.getByRole('table', { name: '表格' }).locator(`[data-issue-id="${issue.id}"]`);
  await row.waitFor();

  await press(row.getByRole('button', { name: '标签', exact: true }));
  await press(page.getByRole('listbox', { name: '标签' }).getByRole('option', { name: label.name }));
  await until(async () => (await getIssue(issue)).labels?.some((l) => l.id === label.id), '在表格里选标签后服务端没挂上标签');
  await page.keyboard.press('Escape');

  await row.locator('input[type="date"]').fill('2031-05-06');
  await until(async () => (await getIssue(issue)).due_date === '2031-05-06', '在表格里改截止日期后服务端日期没变');
  assert.ok(!page.url().includes(`/issues/${issue.id}`), '在单元格里改属性时打开了任务详情');
  await chooseMode('列表');
});

test(acc.case('D-1501', '表格行内改名：悬停点铅笔，回车保存、Esc 放弃；再点铅笔改成别的、点别处也保存；不会打开任务详情'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('表格');
  const row = page.getByRole('table', { name: '表格' }).locator(`[data-issue-id="${issue.id}"]`);
  await row.waitFor();
  const input = row.getByRole('textbox', { name: '重命名任务', exact: true });

  const enter = accName('renamed');
  await press(row.getByRole('button', { name: '重命名任务', exact: true }));
  await input.fill(enter);
  await input.press('Enter');
  await until(async () => (await getIssue(issue)).title === enter, '回车后服务端标题没变');

  await press(row.getByRole('button', { name: '重命名任务', exact: true }));
  await input.fill(accName('discard'));
  await input.press('Escape');
  await input.waitFor({ state: 'detached' });
  assert.equal((await getIssue(issue)).title, enter, 'Esc 之后标题还是被改了');

  const blur = accName('blurred');
  await press(row.getByRole('button', { name: '重命名任务', exact: true }));
  await input.fill(blur);
  await page.getByRole('main').getByRole('button', { name: '显示', exact: true }).focus();
  await until(async () => (await getIssue(issue)).title === blur, '输入框失焦后服务端标题没变');
  assert.ok(!page.url().includes(`/issues/${issue.id}`), '行内改名时打开了任务详情');
  await chooseMode('列表');
});

test(acc.case('D-1502', '表格行标题旁的「+」添加子任务：弹出新建任务，建完这条任务成了原任务的子任务'), async () => {
  const space = await createSpace();
  const parent = await createIssue(space, {});
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('表格');
  const row = page.getByRole('table', { name: '表格' }).locator(`[data-issue-id="${parent.id}"]`);
  await row.waitFor();
  await press(row.getByRole('button', { name: '添加子任务', exact: true }));
  const child = await createViaDialog(space);
  assert.equal(child.parent_id, parent.id, '「+」建出来的任务不是原任务的子任务');
  await chooseMode('列表');
});

test(acc.case('D-1503', '表格整行可点：点行里的空白处打开任务；开了按状态分组后点分组行任意位置折叠 / 展开，点一下只翻一次'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { status: 'in_progress' });
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('表格');
  const table = page.getByRole('table', { name: '表格' });
  const row = table.locator(`[data-issue-id="${issue.id}"]`);
  await row.waitFor();

  await press(page.getByRole('button', { name: '显示', exact: true }));
  await press(page.getByRole('radiogroup', { name: '分组', exact: true }).getByRole('radio', { name: '状态', exact: true }));
  await page.keyboard.press('Escape');
  const group = table.locator('[data-group="in_progress"]');
  await group.waitFor();
  const gbox = await group.boundingBox();
  const blank = (box) => ({ position: { x: box.width - 12, y: box.height / 2 } }); // 行最右边的空白
  await group.click(blank(gbox));
  await row.waitFor({ state: 'detached' });
  await group.click(blank(gbox));
  await row.waitFor();

  await row.click(blank(await row.boundingBox()));
  await until(async () => page.url().includes(`/issues/${issue.id}`), '点表格行的空白处没有打开任务');
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('列表');
});

test(acc.case('D-1504', '表格先勾一行、按住 Shift 再勾另一行：中间整段都被选上，批量条写「已选 N 条」'), async () => {
  const space = await createSpace();
  for (let i = 0; i < 4; i += 1) await createIssue(space, { status: 'todo' });
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('表格');
  const table = page.getByRole('table', { name: '表格' });
  const boxes = table.locator('tbody tr[data-issue-id] input[type="checkbox"]');
  await until(async () => (await boxes.count()) === 4, '表格里不是 4 行');

  await boxes.nth(0).click();
  await boxes.nth(3).click({ modifiers: ['Shift'] });
  await bar().getByText('已选 4 条').waitFor();
  for (let i = 0; i < 4; i += 1) assert.ok(await boxes.nth(i).isChecked(), `第 ${i + 1} 行没被选上`);
  await boxes.nth(0).click();
  await boxes.nth(3).click({ modifiers: ['Shift'] });
  await bar().waitFor({ state: 'detached' });
  await chooseMode('列表');
});

test(acc.case('D-1505', '列表组头有整组全选框：勾上整组都被选中；取消其中一行后变成「部分选中」；再勾补齐'), async () => {
  const space = await createSpace();
  for (let i = 0; i < 3; i += 1) await createIssue(space, { status: 'todo' });
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('列表');
  const group = page.locator('section[data-status="todo"]');
  const all = group.getByRole('checkbox', { name: '全选「待办」', exact: true });
  await all.waitFor();
  await all.check();
  await bar().getByText('已选 3 条').waitFor();

  const first = group.locator('[data-issue-id]').first();
  await first.hover();
  await first.getByRole('checkbox').uncheck();
  await bar().getByText('已选 2 条').waitFor();
  assert.equal(await all.evaluate((el) => el.indeterminate), true, '没选全时组头全选框不是部分选中');
  assert.equal(await all.isChecked(), false);
  await all.check();
  await bar().getByText('已选 3 条').waitFor();
  await all.uncheck();
  await bar().waitFor({ state: 'detached' });
});

test(acc.case('D-1506', '列表里折叠一个状态组，离开任务页再回来仍是折叠的；展开后同样被记住'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { status: 'todo' });
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('列表');
  const group = page.locator('section[data-status="todo"]');
  const toggle = group.locator('header button[aria-expanded]');
  await group.locator(`[data-issue-id="${issue.id}"]`).waitFor();
  await press(toggle);
  await until(async () => (await toggle.getAttribute('aria-expanded')) === 'false', '点组头后没有折叠');

  await go(page, `#/team/${space.id}/my-issues`);
  await go(page, `#/team/${space.id}/issues`);
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false', '回到任务页后折叠的组又展开了');
  assert.equal(await group.locator(`[data-issue-id="${issue.id}"]`).count(), 0, '折叠的组里还列着任务');

  await press(toggle);
  await group.locator(`[data-issue-id="${issue.id}"]`).waitFor();
  await go(page, `#/team/${space.id}/my-issues`);
  await go(page, `#/team/${space.id}/issues`);
  await group.locator(`[data-issue-id="${issue.id}"]`).waitFor();
});

test(acc.case('D-1507', '「我的任务」看板列的「+」：新建任务弹窗打开，建完任务落在这一列的状态上，并且分给我'), async () => {
  const space = await createSpace();
  await createIssue(space, { status: 'in_progress', assignee_type: 'member', assignee_id: me.userId });
  await go(page, `#/team/${space.id}/my-issues`);
  await chooseMode('看板');
  const column = page.getByRole('region', { name: '进行中', exact: true });
  await press(column.getByRole('button', { name: '在「进行中」里新建任务', exact: true }));
  const created = await createViaDialog(space);
  assert.equal(created.status, 'in_progress', '在「进行中」列点「+」建的任务状态不是进行中');
  assert.equal(created.assignee_id, me.userId, '在「分配给我」里建的任务没有分给我');
  await column.locator(`[data-issue-id="${created.id}"]`).waitFor();
});

test(acc.case('D-1508', '「我的任务」列表组头的「+」和成员详情页任务列表组头的「+」：建出来的任务状态是这一组的状态'), async () => {
  const space = await createSpace();
  await createIssue(space, { status: 'in_progress', assignee_type: 'member', assignee_id: me.userId });
  await go(page, `#/team/${space.id}/my-issues`);
  await chooseMode('列表');
  await press(page.locator('section[data-status="in_progress"]').getByRole('button', { name: '在「进行中」里新建任务', exact: true }));
  const mine = await createViaDialog(space);
  assert.equal(mine.status, 'in_progress', '「我的任务」列表组头的「+」没有预填状态');

  await go(page, `#/team/${space.id}/members/${me.userId}`);
  const group = page.locator('section[data-status="in_progress"]');
  await group.waitFor();
  await press(group.getByRole('button', { name: '在「进行中」里新建任务', exact: true }));
  const fromMember = await createViaDialog(space);
  assert.equal(fromMember.status, 'in_progress', '成员详情页组头的「+」没有预填状态');
});

test(acc.case('D-1509', '项目列表（表格）里直接改状态、优先级、负责人：点一下选值，服务端当场变，不会进入项目详情'), async () => {
  const space = await createSpace();
  const project = await createProject(space);
  await go(page, `#/team/${space.id}/projects`);
  const row = page.getByRole('row').filter({ hasText: project.title });
  await row.waitFor();

  await press(row.getByRole('button', { name: '状态', exact: true }));
  await press(page.getByRole('option', { name: '进行中', exact: true }));
  await until(async () => (await getProject(project)).status === 'in_progress', '在项目列表选「进行中」后服务端状态没变');

  await press(row.getByRole('button', { name: '优先级', exact: true }));
  await press(page.getByRole('option', { name: '紧急', exact: true }));
  await until(async () => (await getProject(project)).priority === 'urgent', '在项目列表选「紧急」后服务端优先级没变');

  await press(row.getByRole('button', { name: '负责人', exact: true }));
  await press(page.getByRole('listbox', { name: '负责人' }).getByRole('option').nth(1)); // 第 0 项是「无负责人」
  await until(async () => (await getProject(project)).lead_id === me.userId, '在项目列表选负责人后服务端负责人没变成我');
  assert.ok(!page.url().includes(`/projects/${project.id}`), '在项目列表里改属性时进入了项目详情');
});

test(acc.case('D-1510', '项目卡片上直接改状态、优先级、负责人，同样当场生效，不进入项目详情'), async () => {
  const space = await createSpace();
  const project = await createProject(space);
  await go(page, `#/team/${space.id}/projects`);
  await press(page.getByRole('button', { name: '视图', exact: true }));
  await press(page.getByRole('option', { name: '卡片', exact: true }));
  const card = page.getByTestId('project-card').filter({ hasText: project.title });
  await card.waitFor();

  await press(card.getByRole('button', { name: '状态', exact: true }));
  await press(page.getByRole('option', { name: '已暂停', exact: true }));
  await until(async () => (await getProject(project)).status === 'paused', '在项目卡片选「已暂停」后服务端状态没变');

  await press(card.getByRole('button', { name: '优先级', exact: true }));
  await press(page.getByRole('option', { name: '高', exact: true }));
  await until(async () => (await getProject(project)).priority === 'high', '在项目卡片选「高」后服务端优先级没变');

  await press(card.getByRole('button', { name: '负责人', exact: true }));
  await press(page.getByRole('listbox', { name: '负责人' }).getByRole('option').nth(1));
  await until(async () => (await getProject(project)).lead_id === me.userId, '在项目卡片选负责人后服务端负责人没变成我');
  assert.ok(!page.url().includes(`/projects/${project.id}`), '在项目卡片上改属性时进入了项目详情');

  await press(page.getByRole('button', { name: '视图', exact: true }));
  await press(page.getByRole('option', { name: '表格', exact: true }));
});

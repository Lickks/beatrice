// Team · 任务视图（桌面）：D-2034 订阅的我筛选；D-239 ~ D-240、D-246 ~ D-248、D-903（每组滚到底加载更多）、D-904（负责人按常用度排）。
// 团队空间、任务经控制面对外接口准备；收尾删团队空间（视图、置顶随空间一起删）。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, TEAM_MODEL, test, USER } from './desktop.mjs';
import { dragDrop } from './dnd.mjs';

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

/** 视图在一个带文字的下拉里（「看板 ▾」）：点开再选 */
const viewMenu = () => page.getByRole('button', { name: /^视图：/ });
async function chooseMode(name) {
  await viewMenu().click(); // radix 菜单用真实点击打开
  await press(page.getByRole('menuitemradio', { name, exact: true }));
}
/** 保存的视图在视图下拉里（全部任务 / 个人 / 团队）：点开下拉选一个 */
async function chooseView(name) {
  await viewMenu().click();
  await press(page.getByRole('menuitemradio', { name, exact: true }));
}
/** 视图下拉里这个视图是否是选中的（看完关掉下拉） */
async function viewSelected(name) {
  await viewMenu().click();
  const item = page.getByRole('menuitemradio', { name, exact: true });
  const on = (await item.count()) === 1 && (await item.getAttribute('aria-checked')) === 'true';
  await page.keyboard.press('Escape');
  return on;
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

test(acc.case('D-239', '表格：选列、表头排序、列内改状态、批量改优先级与删除；泳道、甘特'), async () => {
  const space = await createSpace();
  const a = await createIssue(space, { title: 'acc-a', start_date: '2026-01-05', due_date: '2026-01-09' });
  const b = await createIssue(space, { title: 'acc-b' });
  const c = await createIssue(space, { title: 'acc-c' });
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('表格');
  const table = page.getByRole('table', { name: '表格' });
  await table.waitFor();

  await press(page.getByRole('button', { name: '显示', exact: true }));
  await page.getByRole('switch', { name: '编号', exact: true }).check();
  await page.keyboard.press('Escape');
  await table.getByRole('columnheader', { name: '编号' }).waitFor();

  const header = table.getByRole('columnheader', { name: /^标题/ }).getByRole('button');
  await press(header);
  await until(async () => (await header.getAttribute('aria-sort')) === 'ascending', '点「标题」后没有按标题升序');
  await press(header);
  await until(async () => (await header.getAttribute('aria-sort')) === 'descending', '再点「标题」没有变成降序');

  const rowA = table.locator(`[data-issue-id="${a.id}"]`);
  await press(rowA.getByRole('button', { name: '状态', exact: true }));
  await press(page.getByRole('option', { name: '进行中', exact: true }));
  await until(async () => (await getIssue(a)).status === 'in_progress', '表格里改状态没写到服务端');

  for (const issue of [a, b]) await page.getByRole('checkbox', { name: `选中 ${issue.identifier}`, exact: true }).check();
  const bar = page.getByRole('toolbar', { name: '批量操作' });
  await bar.getByText('已选 2 条').waitFor();
  await press(bar.getByRole('button', { name: '优先级', exact: true }));
  await press(page.getByRole('option', { name: '高', exact: true }));
  await until(async () => (await getIssue(a)).priority === 'high' && (await getIssue(b)).priority === 'high', '批量改优先级没生效');

  await page.getByRole('checkbox', { name: `选中 ${a.identifier}`, exact: true }).uncheck();
  await page.getByRole('checkbox', { name: `选中 ${b.identifier}`, exact: true }).uncheck();
  await page.getByRole('checkbox', { name: `选中 ${c.identifier}`, exact: true }).check();
  await press(bar.getByRole('button', { name: '删除', exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }));
  await table.locator(`[data-issue-id="${c.id}"]`).waitFor({ state: 'detached' });

  await chooseMode('泳道');
  await page.locator('[data-lane="none"]').getByText('无负责人').waitFor();
  await chooseMode('甘特');
  await page.getByRole('button', { name: `${a.identifier} 2026-01-05 → 2026-01-09` }).waitFor();
  await page.getByRole('list', { name: '没有日期' }).locator(`[data-issue-id="${b.id}"]`).waitFor();

  await chooseMode('列表');
});

test(acc.case('D-240', '保存视图：保存、切回、改了再保存、改名置顶、从侧栏打开、删除'), async () => {
  const space = await createSpace();
  const high = await createIssue(space, { priority: 'high' });
  const low = await createIssue(space, { priority: 'low' });
  await go(page, `#/team/${space.id}/issues`);
  await page.locator(`[data-issue-id="${low.id}"]`).waitFor();

  await press(page.getByRole('button', { name: '筛选', exact: true }));
  await press(page.getByRole('button', { name: '优先级', exact: true }));
  await press(page.getByRole('option', { name: '高', exact: true }));
  await page.keyboard.press('Escape');
  await page.locator(`[data-issue-id="${low.id}"]`).waitFor({ state: 'detached' });
  await chooseMode('看板');

  const name = accName('view');
  await viewMenu().click();
  await press(page.getByRole('menuitem', { name: '保存当前视图…', exact: true }));
  const dialog = page.getByRole('dialog', { name: '保存视图' });
  await dialog.getByRole('textbox', { name: '视图名称' }).fill(name);
  await dialog.getByRole('checkbox', { name: '共享给团队' }).check();
  await press(dialog.getByRole('button', { name: '保存', exact: true }));
  await until(async () => viewSelected(name), '保存后视图没有被选中');
  const views = await api('GET', `/team/v1/spaces/${space.id}/issue-views`);
  const saved = views.find((v) => v.name === name);
  assert.ok(saved?.shared, '视图没有共享');

  await chooseView('全部任务');
  await chooseView(name);
  await until(async () => (await page.getByRole('button', { name: '视图：看板', exact: true }).count()) === 1, '打开视图没回到看板');
  await page.locator(`[data-issue-id="${high.id}"]`).waitFor();
  assert.equal(await page.locator(`[data-issue-id="${low.id}"]`).count(), 0, '视图里不该有低优先级任务');

  await chooseMode('列表');
  await press(page.getByRole('button', { name: '保存', exact: true }));
  await until(async () => (await api('GET', `/team/v1/spaces/${space.id}/issue-views`)).find((v) => v.id === saved.id)?.config.mode === 'list',
    '点「保存」后服务端视图的模式没变成列表');

  const renamed = accName('view');
  await viewMenu().click();
  await press(page.getByRole('menuitem', { name: '管理视图…', exact: true }));
  const manage = page.getByRole('dialog', { name: '管理视图' });
  const row = manage.locator(`[data-view-id="${saved.id}"]`);
  await row.getByRole('textbox', { name: '视图名称' }).fill(renamed);
  await row.getByRole('textbox', { name: '视图名称' }).press('Enter');
  await press(row.getByRole('button', { name: '置顶到侧栏', exact: true }));
  await row.getByRole('button', { name: '取消置顶', exact: true }).waitFor();
  await press(manage.getByRole('button', { name: '关闭', exact: true }));

  await chooseView('全部任务');
  const pinned = page.getByRole('navigation').getByRole('link', { name: renamed, exact: true });
  await press(pinned);
  await until(async () => viewSelected(renamed), '点侧栏置顶没有打开这个视图');

  await viewMenu().click();
  await press(page.getByRole('menuitem', { name: '管理视图…', exact: true }));
  await press(manage.locator(`[data-view-id="${saved.id}"]`).getByRole('button', { name: '删除', exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }));
  await manage.locator(`[data-view-id="${saved.id}"]`).waitFor({ state: 'detached' });
  await press(manage.getByRole('button', { name: '关闭', exact: true }));
  await until(async () => {
    await viewMenu().click();
    const gone = (await page.getByRole('menuitemradio', { name: renamed, exact: true }).count()) === 0;
    await page.keyboard.press('Escape');
    return gone;
  }, '删掉的视图还在视图下拉里');
  await pinned.waitFor({ state: 'detached' });
});

/** 表头换列序用的是原生 HTML5 拖放（不是 dnd-kit）：按拖放事件派发（共用一个 DataTransfer） */
async function dragHeader(source, target) {
  const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
  await source.dispatchEvent('dragstart', { dataTransfer });
  await target.dispatchEvent('dragover', { dataTransfer });
  await target.dispatchEvent('drop', { dataTransfer });
  await source.dispatchEvent('dragend', { dataTransfer });
}

async function chooseInDisplay(group, option) {
  await press(page.getByRole('button', { name: '显示', exact: true }));
  await press(page.getByRole('radiogroup', { name: group, exact: true }).getByRole('radio', { name: option, exact: true }));
  await page.keyboard.press('Escape');
}

test(acc.case('D-246', '看板按负责人 / 单选属性分列，拖到别的列即改负责人 / 属性'), async () => {
  const space = await createSpace();
  const prop = await api('POST', `/team/v1/spaces/${space.id}/properties`, {
    body: { name: accName('env'), type: 'select', config: { options: [{ name: 'prod', color: '#ff0000' }, { name: 'dev', color: '#00ff00' }] } },
  });
  const [prod] = prop.config.options;
  const mine = await createIssue(space, { assignee_type: 'member', assignee_id: me.userId });
  const loose = await createIssue(space, {});
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('看板');
  await chooseInDisplay('分组', '负责人');
  const myColumn = page.locator(`[data-group="member:${me.userId}"]`);
  await myColumn.locator(`[data-issue-id="${mine.id}"]`).waitFor();
  await page.getByRole('region', { name: '无负责人', exact: true }).locator(`[data-issue-id="${loose.id}"]`).waitFor();
  await dragDrop(page, page.locator(`[data-issue-id="${loose.id}"]`), myColumn);
  await until(async () => (await getIssue(loose)).assignee_id === me.userId, '拖到我的列后负责人没变成我');
  await myColumn.locator(`[data-issue-id="${loose.id}"]`).waitFor();

  await chooseInDisplay('分组', prop.name);
  const prodColumn = page.getByRole('region', { name: 'prod', exact: true });
  await page.getByRole('region', { name: 'dev', exact: true }).waitFor();
  await page.getByRole('region', { name: '无值', exact: true }).locator(`[data-issue-id="${mine.id}"]`).waitFor();
  await dragDrop(page, page.locator(`[data-issue-id="${mine.id}"]`), prodColumn);
  await until(async () => (await getIssue(mine)).properties?.[prop.id] === prod.id, '拖到 prod 列后属性没变成 prod');
  await prodColumn.locator(`[data-issue-id="${mine.id}"]`).waitFor();
  await chooseInDisplay('分组', '状态');
  await chooseMode('列表');
});

test(acc.case('D-247', '表格：拖表头改列宽、拖表头换列序、子任务缩进可折叠、按状态分组可折叠'), async () => {
  const space = await createSpace();
  const parent = await createIssue(space, { title: 'acc-parent' });
  const kid = await createIssue(space, { title: 'acc-kid', parent_id: parent.id });
  const busy = await createIssue(space, { title: 'acc-busy', status: 'in_progress' });
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('表格');
  const table = page.getByRole('table', { name: '表格' });
  await table.waitFor();

  const status = table.locator('th[data-column="status"]');
  const before = (await status.boundingBox()).width;
  const edge = (await status.getByRole('separator').boundingBox());
  await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
  await page.mouse.down();
  await page.mouse.move(edge.x + 80, edge.y + edge.height / 2, { steps: 5 });
  await page.mouse.up();
  await until(async () => (await status.boundingBox()).width > before + 40, '拖表头右缘后「状态」列没变宽');

  const order = () => table.locator('thead th[data-column]').evaluateAll((ths) => ths.map((th) => th.dataset.column));
  assert.deepEqual((await order()).slice(0, 3), ['title', 'status', 'priority']);
  await dragHeader(table.locator('th[data-column="priority"]'), status);
  await until(async () => (await order()).slice(0, 3).join() === 'title,priority,status', '拖「优先级」表头到「状态」上后列序没变');

  const kidRow = table.locator(`[data-issue-id="${kid.id}"]`);
  assert.equal(await kidRow.getAttribute('data-depth'), '1', '子任务没有缩进在父任务下面');
  await press(table.locator(`[data-issue-id="${parent.id}"]`).getByRole('button', { name: '展开 / 收起子任务' }));
  await kidRow.waitFor({ state: 'detached' });

  await press(page.getByRole('button', { name: '显示', exact: true }));
  await press(page.getByRole('radiogroup', { name: '分组', exact: true }).getByRole('radio', { name: '状态', exact: true }));
  await page.keyboard.press('Escape');
  const started = table.locator('[data-group="in_progress"]');
  await started.waitFor();
  await table.locator(`[data-issue-id="${busy.id}"]`).waitFor();
  await press(started.getByRole('button'));
  await table.locator(`[data-issue-id="${busy.id}"]`).waitFor({ state: 'detached' });
  await chooseMode('列表');
});

test(acc.case('D-248', '属性筛选：数字属性选「>」填 3 回车 → 只剩大于 3 的，筛选条显示「> 3」'), async () => {
  const space = await createSpace();
  const prop = await api('POST', `/team/v1/spaces/${space.id}/properties`, { body: { name: accName('points'), type: 'number' } });
  const big = await createIssue(space, { properties: { [prop.id]: 5 } });
  const small = await createIssue(space, { properties: { [prop.id]: 1 } });
  await go(page, `#/team/${space.id}/issues`);
  await page.locator(`[data-issue-id="${small.id}"]`).waitFor();
  await press(page.getByRole('button', { name: '筛选', exact: true }));
  await press(page.getByRole('button', { name: '属性', exact: true }));
  await press(page.getByRole('radiogroup', { name: '匹配方式' }).getByRole('radio', { name: '>', exact: true }));
  const input = page.getByRole('spinbutton', { name: `${prop.name} 的值` });
  await input.fill('3');
  await input.press('Enter');
  await page.keyboard.press('Escape');
  await page.locator(`[data-issue-id="${small.id}"]`).waitFor({ state: 'detached' });
  await page.locator(`[data-issue-id="${big.id}"]`).waitFor();
  await page.locator(`[data-filter-chip="property:${prop.id}"]`).getByText('> 3').waitFor();
  await press(page.locator(`[data-filter-chip="property:${prop.id}"]`).getByRole('button'));
  await page.locator(`[data-issue-id="${small.id}"]`).waitFor();
});

test(acc.case('D-903', '看板每列、列表每组先 50 条，条数按全量；滚到底加载更多，到底写「没有更多了」'), async () => {
  const space = await createSpace();
  for (let n = 0; n < 55; n += 1) await createIssue(space, { title: `acc-todo-${n}`, status: 'todo' });
  const cards = (scope) => scope.locator('[data-issue-id]');
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('看板');
  const column = page.getByRole('region', { name: '待办', exact: true });
  await until(async () => (await cards(column).count()) === 50, '看板「待办」列没有先放 50 张卡片');
  assert.match(await column.locator('header').innerText(), /\b55\b/, '「待办」列头不是全量 55');
  await column.getByTestId('load-more').scrollIntoViewIfNeeded();
  await until(async () => (await cards(column).count()) === 55, '看板滚到底没有补齐到 55 张');
  await column.getByText('没有更多了', { exact: true }).waitFor();

  await chooseMode('列表');
  // 重新打开任务页：从第一页开始
  await go(page, `#/team/${space.id}/projects`);
  await go(page, `#/team/${space.id}/issues`);
  const group = page.locator('section[data-status="todo"]');
  await until(async () => (await cards(group).count()) === 50, '列表「待办」组没有先放 50 行');
  assert.match(await group.locator('header').first().innerText(), /\b55\b/, '「待办」组标题不是全量 55');
  await group.getByTestId('load-more').scrollIntoViewIfNeeded();
  await until(async () => (await cards(group).count()) === 55, '列表滚到底没有补齐到 55 行');
  await group.getByText('没有更多了', { exact: true }).waitFor();
});

test(acc.case('D-904', '新建任务的负责人选择器：常派的数字员工排在前面'), async () => {
  const space = await createSpace();
  const made = [];
  for (const tag of ['a', 'b']) {
    const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
      body: { name: accName(`emp-${tag}`), engine: 'claude', model: TEAM_MODEL, access: 'space', instructions: '只回复 OK，不做别的。' },
    });
    cleanups.unshift(async () => {
      await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
      await admin('admin_operator_delete', { name: emp.username });
    });
    made.push(emp);
  }
  const [first, second] = made;
  // 待规划不起运行
  for (let n = 0; n < 2; n += 1) await createIssue(space, { status: 'backlog', assignee_type: 'employee', assignee_id: second.id });
  await go(page, `#/team/${space.id}/issues`);
  await press(page.getByRole('main').getByRole('button', { name: '新建任务', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建任务' });
  await press(dialog.getByRole('button', { name: '负责人', exact: true }));
  await page.getByRole('option', { name: new RegExp(first.name) }).waitFor();
  const names = await page.getByRole('option').allInnerTexts();
  const at = (emp) => names.findIndex((n) => n.includes(emp.name));
  assert.ok(at(second) >= 0 && at(second) < at(first), `常派的数字员工没排在前面：${names.join(' / ')}`);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
});

test(acc.case('D-2034', '任务页「筛选」里「订阅的我」：打开只剩我订阅了的任务，筛选条出现「订阅的我」chip，点 × 清掉恢复全部'), async () => {
  const space = await createSpace();
  const a = await createIssue(space, { title: accName('sub-a') });
  const b = await createIssue(space, { title: accName('sub-b') });
  await api('POST', `/team/v1/issues/${b.id}/unsubscribe`, { body: {} }); // 建的时候自动订阅，这里退订 B
  await go(page, `#/team/${space.id}/issues`);
  await page.locator(`[data-issue-id="${a.id}"]`).waitFor();
  await page.locator(`[data-issue-id="${b.id}"]`).waitFor();
  await press(page.getByRole('button', { name: '筛选', exact: true }));
  await press(page.getByRole('button', { name: '订阅的我', exact: true }));
  await page.keyboard.press('Escape');
  await page.locator(`[data-issue-id="${b.id}"]`).waitFor({ state: 'detached' });
  await page.locator(`[data-issue-id="${a.id}"]`).waitFor();
  await page.locator('[data-filter-chip="subscribed"]').waitFor();
  await press(page.locator('[data-filter-chip="subscribed"]').getByRole('button'));
  await page.locator(`[data-issue-id="${b.id}"]`).waitFor();
});

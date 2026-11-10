// Team · 任务列表与看板体验（桌面）：D-268 ~ D-271、D-454（任务页默认看板）、D-455（我的任务换页签保持视图）、D-277 ~ D-293、D-309 ~ D-313、D-324、D-337。
// 以及 D-341（看板两边的滚动按钮，一次一列）、D-342（新建任务两种模式共用一份草稿）、D-351（另一种模式写的草稿先问再恢复）。
// D-355（运行状态胶囊点开列出谁在做哪条、哪条失败，计数跟着筛选走）、D-356（删个人视图的确认文案）、D-357（Esc 关新建任务提示已存草稿）。
// D-2043（「在工作」从运行胶囊打开、存进视图，切走再回来还在）、D-2046（保存的视图带「在工作」：打开是按下的，关掉存回去就没了）。
// D-2275（任务详情顶栏只留私聊、新窗口、更多；订阅挪到「动态」标题旁）。
// 团队空间、数字员工、任务经控制面对外接口准备；收尾删团队空间和数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, TEAM_MODEL, test, USER, WEEKLY } from './desktop.mjs';

let page;
let me;
const cleanups = [];
const weekly = { skip: !WEEKLY && '每周档' };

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
const findIssues = async (space, q) => (await api('GET', `/team/v1/spaces/${space.id}/issues?q=${encodeURIComponent(q)}`)).issues;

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
const newIssueButton = () => page.getByRole('main').getByRole('button', { name: '新建任务', exact: true });
const createDialog = () => page.getByRole('dialog', { name: '新建任务' });

async function chooseInDisplay(group, option) {
  await press(page.getByRole('button', { name: '显示', exact: true }));
  await press(page.getByRole('radiogroup', { name: group, exact: true }).getByRole('radio', { name: option, exact: true }));
  await page.keyboard.press('Escape');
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

test(acc.case('D-268', '列表：空分组默认收起；在分组标题「+」里新建，任务落在这一组并提示已创建'), async () => {
  const space = await createSpace();
  const todo = await createIssue(space, { status: 'todo' });
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('列表');
  await page.locator(`[data-issue-id="${todo.id}"]`).waitFor();

  const started = page.locator('section[data-status="in_progress"]');
  const toggle = started.locator('header button[aria-expanded]');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false', '空的「进行中」分组没有默认收起');
  assert.equal(await page.locator('section[data-status="todo"] header button[aria-expanded]').getAttribute('aria-expanded'), 'true');

  await press(started.getByRole('button', { name: '在「进行中」里新建任务', exact: true }));
  const title = accName('issue');
  await createDialog().getByLabel('标题', { exact: true }).fill(title);
  await press(createDialog().getByRole('button', { name: '创建任务', exact: true }));
  await createDialog().waitFor({ state: 'detached' });
  await page.getByText(/^已创建 /).first().waitFor();
  const [created] = await until(async () => {
    const list = await findIssues(space, title);
    return list.length && list;
  }, `任务「${title}」没建出来`);
  assert.equal(created.status, 'in_progress', '在「进行中」分组里新建的任务状态不是进行中');
  await started.locator(`[data-issue-id="${created.id}"]`).waitFor();
});

test(acc.case('D-454', '第一次打开任务页默认是看板：视图按钮写「视图：看板」，「待办」列里有这条任务；换成列表后再回来仍是列表'), async () => {
  const space = await createSpace();
  const todo = await createIssue(space, { status: 'todo' });
  await go(page, `#/team/${space.id}/issues`);
  await page.getByRole('button', { name: '视图：看板', exact: true }).waitFor();
  await page.getByRole('region', { name: '待办', exact: true }).locator(`[data-issue-id="${todo.id}"]`).waitFor();

  await chooseMode('列表');
  await go(page, `#/team/${space.id}/my-issues`);
  await go(page, `#/team/${space.id}/issues`);
  await page.getByRole('button', { name: '视图：列表', exact: true }).waitFor();
});

test(acc.case('D-455', '我的任务：第一次打开默认是看板，换「我创建的」「我的数字员工和小队」页签，视图仍是看板，换回来也是；换成列表同理'), async () => {
  const space = await createSpace();
  await createIssue(space, { status: 'todo' });
  await go(page, `#/team/${space.id}/my-issues`);
  await page.getByRole('button', { name: '视图：看板', exact: true }).waitFor();
  for (const tab of ['我创建的', '我的数字员工和小队', '分配给我']) {
    await press(page.getByRole('tab', { name: tab, exact: true }));
    await page.getByRole('button', { name: '视图：看板', exact: true }).waitFor();
  }
  await chooseMode('列表');
  await press(page.getByRole('tab', { name: '我创建的', exact: true }));
  await page.getByRole('button', { name: '视图：列表', exact: true }).waitFor();
});

test(acc.case('D-269', '新建任务：按 Esc 关掉再打开，标题还在；开「继续创建」建完对话框不关、标题清空'), async () => {
  const space = await createSpace();
  await go(page, `#/team/${space.id}/issues`);
  const title = accName('issue');
  await press(newIssueButton());
  await createDialog().getByLabel('标题', { exact: true }).fill(title);
  await page.keyboard.press('Escape');
  await createDialog().waitFor({ state: 'detached' });

  await press(newIssueButton());
  const input = createDialog().getByLabel('标题', { exact: true });
  assert.equal(await input.inputValue(), title, 'Esc 关掉后再打开，草稿标题丢了');
  await press(createDialog().getByRole('switch', { name: '继续创建' }));
  await press(createDialog().getByRole('button', { name: '创建任务', exact: true }));
  await until(async () => (await findIssues(space, title)).length === 1, `任务「${title}」没建出来`);
  await until(async () => (await input.inputValue()) === '', '继续创建：建完后标题没有清空');
  assert.ok(await createDialog().isVisible(), '继续创建：建完后对话框关掉了');
  await press(createDialog().getByRole('button', { name: '关闭', exact: true }));
  await createDialog().waitFor({ state: 'detached' });
});

test(acc.case('D-270', '改已有任务的负责人为数字员工才弹「确认指派？」：点名指派给谁，只有「暂不开始」「确认指派」和右上角 ×，点 × 不改'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const issue = await createIssue(space, {});
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  const props = page.getByRole('region', { name: '属性', exact: true });
  await press(props.getByRole('button', { name: '负责人', exact: true }));
  await press(page.getByRole('option', { name: new RegExp(emp.name) }));

  const confirm = page.getByRole('alertdialog');
  await confirm.getByText('确认指派？', { exact: true }).waitFor();
  await confirm.locator('strong', { hasText: emp.name }).waitFor();
  const buttons = await confirm.getByRole('button').allInnerTexts();
  assert.deepEqual(buttons.map((b) => b.trim()).filter(Boolean).sort(), ['确认指派', '暂不开始'].sort(), `确认框按钮不对：${buttons}`);
  await confirm.getByRole('button', { name: '关闭', exact: true }).waitFor();
  await press(confirm.getByRole('button', { name: '关闭', exact: true }));
  await confirm.waitFor({ state: 'detached' });
  await page.waitForTimeout(1000);
  assert.equal((await api('GET', `/team/v1/issues/${issue.id}`)).assignee_id, null, '点了 × 却改了负责人');
});

test(acc.case('D-271', '看板卡片底部是负责人全名、空列也在、列菜单能隐藏列；列表能按负责人分组；Esc 清掉多选'), async () => {
  const space = await createSpace();
  const members = await api('GET', `/team/v1/spaces/${space.id}/members`);
  const mine = members.find((m) => String(m.user_id) === me.userId);
  const myName = mine.display_name || mine.username;
  const issue = await createIssue(space, { status: 'todo', assignee_type: 'member', assignee_id: me.userId });
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('看板');

  const card = page.locator(`[data-issue-id="${issue.id}"]`);
  await card.getByText(myName, { exact: true }).waitFor();
  const done = page.getByRole('region', { name: '已完成', exact: true });
  await done.waitFor();
  await done.getByRole('button', { name: '「已完成」列操作' }).click(); // radix 菜单用真实点击打开
  await press(page.getByRole('menuitem', { name: '隐藏此列', exact: true }));
  await done.waitFor({ state: 'detached' });
  await press(page.getByRole('button', { name: '显示', exact: true }));
  await page.getByRole('switch', { name: '已完成', exact: true }).check();
  await page.keyboard.press('Escape');
  await done.waitFor();

  await chooseMode('列表');
  await chooseInDisplay('分组', '负责人');
  await page.locator(`section[data-group="member:${me.userId}"]`).locator(`[data-issue-id="${issue.id}"]`).waitFor();
  await chooseInDisplay('分组', '状态');

  await page.getByRole('checkbox', { name: `选中 ${issue.identifier}`, exact: true }).check();
  const bar = page.getByRole('toolbar', { name: '批量操作' });
  await bar.getByText('已选 1 条').waitFor();
  await page.locator('body').press('Escape');
  await bar.waitFor({ state: 'detached' });
});

test(acc.case('D-277', '新建任务的描述：「- 」变成项目符号、没有「预览」；建好后留在原页面提示「已创建 · 查看」'), async () => {
  const space = await createSpace();
  await go(page, `#/team/${space.id}/issues`);
  const before = page.url();
  // 左侧导航的「新建任务」（命令面板同一个弹窗）
  await press(page.getByRole('complementary', { name: '团队导航', exact: true }).getByRole('button', { name: '新建任务', exact: true }));
  const dialog = createDialog();
  const title = accName('issue');
  await dialog.getByLabel('标题', { exact: true }).fill(title);
  const editor = dialog.getByRole('textbox', { name: '添加描述（支持 Markdown）…', exact: true });
  await press(editor);
  await page.keyboard.type('目标：');
  await page.keyboard.press('Enter');
  await page.keyboard.type('- 写清楚');
  await page.keyboard.press('Enter');
  await page.keyboard.type('两条');
  await until(async () => (await editor.locator('ul > li').count()) === 2, '描述里「- 」没有变成两项的项目符号列表');
  assert.equal(await dialog.getByRole('button', { name: '预览', exact: true }).count(), 0, '还有「预览」开关');

  await press(dialog.getByRole('button', { name: '创建任务', exact: true }));
  await dialog.waitFor({ state: 'detached' });
  const [created] = await until(async () => {
    const list = await findIssues(space, title);
    return list.length && list;
  }, `任务「${title}」没建出来`);
  assert.equal(created.description, '目标：\n- 写清楚\n- 两条', '存下来的描述不是 Markdown 列表');
  const toast = page.getByText(`已创建 ${created.identifier}`, { exact: true });
  await toast.waitFor();
  assert.equal(page.url(), before, '建好后离开了任务页');
  await press(page.getByRole('button', { name: '查看', exact: true }));
  await until(async () => page.url().includes(`/issues/${created.id}`), '点提示里的「查看」没有进入任务详情');
});

test(acc.case('D-278', '新建任务的草稿：再打开时标题全选、可「丢弃草稿」'), async () => {
  const space = await createSpace();
  await go(page, `#/team/${space.id}/issues`);
  const title = accName('issue');
  await press(newIssueButton());
  const input = createDialog().getByLabel('标题', { exact: true });
  assert.equal(await createDialog().getByRole('button', { name: '丢弃草稿', exact: true }).count(), 0, '没有草稿时也有「丢弃草稿」');
  await input.fill(title);
  await page.keyboard.press('Escape');
  await createDialog().waitFor({ state: 'detached' });

  await press(newIssueButton());
  await until(async () => (await input.inputValue()) === title, '再打开时草稿标题不在');
  await until(
    async () => input.evaluate((el) => el.selectionStart === 0 && el.selectionEnd === el.value.length),
    '再打开时草稿标题没有全选',
  );
  await page.keyboard.type('换一个');
  assert.equal(await input.inputValue(), '换一个', '接着打字接在了旧草稿后面');
  await press(createDialog().getByRole('button', { name: '丢弃草稿', exact: true }));
  assert.equal(await input.inputValue(), '', '丢弃草稿后标题没清空');
  await createDialog().getByRole('button', { name: '丢弃草稿', exact: true }).waitFor({ state: 'detached' });
  await page.keyboard.press('Escape');
  await createDialog().waitFor({ state: 'detached' });
  await press(newIssueButton());
  assert.equal(await input.inputValue(), '', '丢弃后再打开又出现了草稿');
  await press(createDialog().getByRole('button', { name: '关闭', exact: true }));
});

test(acc.case('D-279', '页头条数不算隐藏的「已取消」，底部写着隐藏了几条、可取消隐藏；看板卡片默认不显示项目'), async () => {
  const space = await createSpace();
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  const todo = await createIssue(space, { status: 'todo', project_id: project.id });
  const cancelled = await createIssue(space, { status: 'cancelled' });
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('列表');
  await page.locator(`[data-issue-id="${todo.id}"]`).waitFor();
  const main = page.getByRole('main');
  await main.getByText('共 1 条', { exact: true }).waitFor();
  assert.equal(await page.locator(`[data-issue-id="${cancelled.id}"]`).count(), 0, '已取消的任务默认就显示了');
  await main.getByText('已隐藏 1 条「已取消」的任务', { exact: true }).waitFor();
  await press(main.getByRole('button', { name: '取消隐藏', exact: true }));
  await page.locator(`[data-issue-id="${cancelled.id}"]`).waitFor();
  await main.getByText('共 2 条', { exact: true }).waitFor();
  await main.getByText('已隐藏 1 条「已取消」的任务', { exact: true }).waitFor({ state: 'detached' });

  await chooseMode('看板');
  const card = page.locator(`[data-issue-id="${todo.id}"]`);
  await card.waitFor();
  assert.ok(!(await card.innerText()).includes(project.title), '看板卡片默认显示了项目名');
  await chooseMode('列表');
});

test(acc.case('D-281', '新建任务切到「用数字员工创建」：写一段话交给数字员工，提示已交给它；下次打开记住模式，可切回手动'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  await go(page, `#/team/${space.id}/issues`);
  const agentDialog = () => page.getByRole('dialog', { name: '用数字员工创建' });
  try {
    await press(newIssueButton());
    await createDialog().getByLabel('标题', { exact: true }).waitFor();
    await press(createDialog().getByRole('button', { name: '用数字员工创建', exact: true }));
    const dialog = agentDialog();
    await dialog.waitFor();
    assert.equal(await dialog.getByLabel('标题', { exact: true }).count(), 0, '数字员工模式下还有标题框');
    const actor = dialog.getByRole('button', { name: '由谁创建', exact: true });
    await until(async () => (await actor.innerText()).includes(emp.name), '没有默认选上这位数字员工');
    const words = accName('quick');
    await press(dialog.getByRole('textbox', { name: /^告诉数字员工要做什么/ }));
    await page.keyboard.type(`记一条跟进：${words}`);
    await press(dialog.getByRole('button', { name: '交给数字员工', exact: true }));
    await dialog.waitFor({ state: 'detached' });
    await page.getByText(`已交给 ${emp.name} 处理，完成后在收件箱通知你`, { exact: true }).waitFor();
    await until(async () => {
      const runs = await api('GET', `/team/v1/spaces/${space.id}/runs?employee_id=${emp.id}`);
      return runs.some((r) => r.kind === 'quick_create');
    }, '服务端没有排出这次「用数字员工创建」的运行');

    await press(newIssueButton());
    await agentDialog().waitFor();
    await press(agentDialog().getByRole('button', { name: '切换到手动填写', exact: true }));
    await createDialog().getByLabel('标题', { exact: true }).waitFor();
    await press(createDialog().getByRole('button', { name: '关闭', exact: true }));
    await createDialog().waitFor({ state: 'detached' });
  } finally {
    // 失败时也把模式放回手动，免得后面的新建任务用例打开就是数字员工模式
    await page.evaluate(() => localStorage.setItem('beatrice.team.createIssueMode', 'manual'));
  }
});

/** 描述里的块结构：段落、列表项、代码块各一条（列表项里的 <p> 不另算），再加行内代码 */
const descriptionShape = (locator) =>
  locator.evaluate((root) => {
    const blocks = [...root.querySelectorAll('p, li, pre')]
      .filter((el) => !(el.tagName === 'P' && el.parentElement?.tagName === 'LI'))
      .map((el) => `${el.tagName.toLowerCase()}:${(el.tagName === 'LI' ? (el.firstChild?.textContent ?? '') : el.textContent ?? '').trim()}`);
    const codes = [...root.querySelectorAll('code')].filter((el) => !el.closest('pre')).map((el) => `code:${el.textContent}`);
    return [...blocks, ...codes];
  });

test(acc.case('D-291', '新建任务的描述所见即所得：列表、段落、代码块、行内代码存下来和详情页一致'), async () => {
  const space = await createSpace();
  await go(page, `#/team/${space.id}/issues`);
  await press(newIssueButton());
  const dialog = createDialog();
  const title = accName('issue');
  await dialog.getByLabel('标题', { exact: true }).fill(title);
  const editor = dialog.getByRole('textbox', { name: '添加描述（支持 Markdown）…', exact: true });
  await press(editor);
  const enter = async (n = 1) => {
    for (let i = 0; i < n; i++) await page.keyboard.press('Enter');
  };
  await page.keyboard.type('要检查：');
  await enter();
  await page.keyboard.type('- 列表视图');
  await enter();
  await page.keyboard.type('- 看板拖拽');
  await enter(2);
  await page.keyboard.type('命令示例：`bun run`');
  await enter();
  await page.keyboard.type('第二段');
  await enter();
  await page.keyboard.type('```');
  await enter();
  await page.keyboard.type('git fetch');
  await enter(3);
  await page.keyboard.type('收尾');

  const expected = ['p:要检查：', 'li:列表视图', 'li:看板拖拽', 'p:命令示例：bun run', 'p:第二段', 'pre:git fetch', 'p:收尾', 'code:bun run'];
  assert.deepEqual(await descriptionShape(editor), expected, '弹窗里的描述结构不对');
  assert.equal(await editor.locator('ul ul').count(), 0, '列表项里又打「- 」多出了一层圆点');

  await press(dialog.getByRole('button', { name: '创建任务', exact: true }));
  await dialog.waitFor({ state: 'detached' });
  const [created] = await until(async () => {
    const list = await findIssues(space, title);
    return list.length && list;
  }, `任务「${title}」没建出来`);
  assert.equal(
    created.description,
    '要检查：\n- 列表视图\n- 看板拖拽\n\n命令示例：`bun run`\n\n第二段\n\n```\ngit fetch\n```\n\n收尾',
    '存下来的描述 Markdown 不对',
  );
  await go(page, `#/team/${space.id}/issues/${created.id}`);
  const description = page.getByRole('textbox', { name: '添加描述（支持 Markdown）…', exact: true });
  await description.locator('pre').waitFor();
  assert.deepEqual(await descriptionShape(description), expected, '详情页描述的结构和弹窗里不一样');
});

test(acc.case('D-292', '新建任务：在「用数字员工创建」里转一圈再切回手动，负责人仍是「无负责人」'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  await go(page, `#/team/${space.id}/issues`);
  const agentDialog = () => page.getByRole('dialog', { name: '用数字员工创建' });
  const assignee = () => createDialog().getByRole('button', { name: '负责人', exact: true });
  const toManual = async () => {
    await press(agentDialog().getByRole('button', { name: '切换到手动填写', exact: true }));
    await assignee().waitFor();
    assert.ok((await assignee().innerText()).includes('无负责人'), `切回手动后负责人变成了：${await assignee().innerText()}`);
  };
  try {
    await press(newIssueButton());
    await assignee().waitFor();
    assert.ok((await assignee().innerText()).includes('无负责人'), '新建任务默认负责人不是「无负责人」');
    await press(createDialog().getByRole('button', { name: '用数字员工创建', exact: true }));
    const actor = agentDialog().getByRole('button', { name: '由谁创建', exact: true });
    await until(async () => (await actor.innerText()).includes(emp.name), '数字员工模式没有默认选上这位数字员工');
    await toManual();

    await press(createDialog().getByRole('button', { name: '用数字员工创建', exact: true }));
    await agentDialog().waitFor();
    await page.keyboard.press('Escape');
    await agentDialog().waitFor({ state: 'detached' });
    await press(newIssueButton());
    await agentDialog().waitFor();
    await toManual();
    await press(createDialog().getByRole('button', { name: '关闭', exact: true }));
    await createDialog().waitFor({ state: 'detached' });
  } finally {
    await page.evaluate(() => localStorage.setItem('beatrice.team.createIssueMode', 'manual'));
  }
});

test(acc.case('D-293', '没有保存的视图时不出「全部任务」，没人干活时工具栏没有「数字员工工作中」；表格也隐藏「已取消」，条数和列表一致'), async () => {
  const space = await createSpace();
  const todo = await createIssue(space, { status: 'todo' });
  const cancelled = await createIssue(space, { status: 'cancelled' });
  await go(page, `#/team/${space.id}/issues`);
  await page.locator(`[data-issue-id="${todo.id}"]`).waitFor();
  const main = page.getByRole('main');
  assert.equal(await page.getByRole('tab', { name: '全部任务', exact: true }).count(), 0, '没有保存的视图也出了「全部任务」');
  assert.equal(await main.getByText(/数字员工工作中/).count(), 0, '没人干活也出了「数字员工工作中」');

  await chooseMode('表格');
  const table = page.getByRole('table', { name: '表格' });
  await table.locator(`[data-issue-id="${todo.id}"]`).waitFor();
  assert.equal(await table.locator(`[data-issue-id="${cancelled.id}"]`).count(), 0, '表格里列出了已取消的任务');
  await main.getByText('共 1 条', { exact: true }).waitFor();
  await main.getByText('已隐藏 1 条「已取消」的任务', { exact: true }).waitFor();
  await press(main.getByRole('button', { name: '取消隐藏', exact: true }));
  await table.locator(`[data-issue-id="${cancelled.id}"]`).waitFor();
  await main.getByText('共 2 条', { exact: true }).waitFor();
  await chooseMode('列表');
});

test(acc.case('D-309', '工具栏照 Multica：筛选维度都在「筛选」里；看板卡片默认没有描述摘要、在「显示」里打开，没负责人写「未分配」；不按状态分组时排序显示「创建时间」、没有「手动」'), async () => {
  const space = await createSpace();
  const high = await createIssue(space, { priority: 'high', description: '**先**看 `日志`' });
  const low = await createIssue(space, { priority: 'low' });
  await go(page, `#/team/${space.id}/issues`);
  await page.locator(`[data-issue-id="${low.id}"]`).waitFor();
  const main = page.getByRole('main');

  assert.equal(await main.getByRole('button', { name: '优先级', exact: true }).count(), 0, '工具栏上还平铺着「优先级」');
  await press(page.getByRole('button', { name: '筛选', exact: true }));
  for (const name of ['状态', '优先级', '负责人', '创建者', '项目', '标签', '日期']) {
    await page.getByRole('button', { name, exact: true }).waitFor();
  }
  await press(page.getByRole('button', { name: '优先级', exact: true }));
  await press(page.getByRole('option', { name: '高', exact: true }));
  await page.keyboard.press('Escape');
  await page.locator(`[data-issue-id="${low.id}"]`).waitFor({ state: 'detached' });
  await page.locator('[data-filter-chip="priority"]').waitFor();
  await press(page.locator('[data-filter-chip="priority"]').getByRole('button'));
  await page.locator(`[data-issue-id="${low.id}"]`).waitFor();

  await chooseMode('看板');
  const card = page.locator(`[data-issue-id="${high.id}"]`);
  await card.getByText('未分配', { exact: true }).waitFor();
  assert.equal(await card.getByText('先看 日志', { exact: true }).count(), 0, '看板卡片默认就显示了描述摘要');
  await press(page.getByRole('button', { name: '显示', exact: true }));
  await press(page.getByRole('switch', { name: '描述', exact: true }));
  await page.keyboard.press('Escape');
  await card.getByText('先看 日志', { exact: true }).waitFor();
  await chooseMode('列表');

  const sortButton = () => page.getByRole('button', { name: '排序', exact: true });
  const grouping = () => page.getByRole('radiogroup', { name: '分组', exact: true });
  await press(page.getByRole('button', { name: '显示', exact: true }));
  assert.ok((await sortButton().innerText()).includes('手动'), '默认排序不是「手动」');
  await press(grouping().getByRole('radio', { name: '负责人', exact: true }));
  await until(async () => (await sortButton().innerText()).includes('创建时间'), '按负责人分组后排序没显示成「创建时间」');
  await page.getByRole('button', { name: '排序方向', exact: true }).getByText('降序', { exact: true }).waitFor();
  await press(sortButton());
  await page.getByRole('option', { name: '更新时间', exact: true }).waitFor();
  assert.equal(await page.getByRole('option', { name: '手动', exact: true }).count(), 0, '不按状态分组时排序里还有「手动」');
  await page.keyboard.press('Escape');
  await page.getByRole('option', { name: '更新时间', exact: true }).waitFor({ state: 'detached' });
  if (!(await grouping().isVisible())) await press(page.getByRole('button', { name: '显示', exact: true }));
  await press(grouping().getByRole('radio', { name: '状态', exact: true }));
  await until(async () => (await sortButton().innerText()).includes('手动'), '切回按状态分组后排序不是「手动」');
  await page.keyboard.press('Escape');
});

test(acc.case('D-310', '运行失败：列表行和看板卡片标「运行失败」，点开是执行记录；工具栏「运行失败 1」只看这条'), weekly, async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await api('POST', `/team/v1/projects/${project.id}/resources`, {
    body: { kind: 'awb', ref: { source: 'git', git_url: 'https://acc-unreachable.invalid/acc/broken.git' } },
  });
  const ok = await createIssue(space, { status: 'todo' });
  const broken = await createIssue(space, { status: 'todo', project_id: project.id, assignee_type: 'employee', assignee_id: emp.id });
  const run = await until(async () => {
    const runs = await api('GET', `/team/v1/issues/${broken.id}/runs`);
    const [latest] = [...runs].sort((a, b) => b.created_at.localeCompare(a.created_at));
    return latest && ['completed', 'failed', 'cancelled'].includes(latest.status) && latest;
  }, '运行没有结束', 300_000);
  assert.equal(run.status, 'failed', `仓库拉不下来，运行却是 ${run.status}`);

  await go(page, `#/team/${space.id}/issues`);
  const row = page.locator(`[data-issue-id="${broken.id}"]`);
  await row.locator(`[data-failed-run-tag="${run.id}"]`).getByText('运行失败', { exact: true }).waitFor();
  assert.equal(await page.locator(`[data-issue-id="${ok.id}"] [data-failed-run-tag]`).count(), 0, '没失败的任务也标了运行失败');

  await page.getByRole('button', { name: /1 失败$/ }).click(); // 只有失败一类时点胶囊直接只看运行失败
  await page.locator(`[data-issue-id="${ok.id}"]`).waitFor({ state: 'detached' });
  await page.locator('[data-filter-chip="failed"]').waitFor();
  await page.getByRole('main').getByText('共 1 条', { exact: true }).waitFor();

  await chooseMode('看板');
  const card = page.locator(`[data-issue-id="${broken.id}"]`);
  await card.locator(`[data-failed-run-tag="${run.id}"]`).waitFor();
  assert.equal(await card.getAttribute('data-failed'), 'true', '卡片没有红色左边');
  assert.ok(!(await card.innerText()).includes('更新'), '运行失败的卡片底部还写着更新时间');
  await press(card.locator(`[data-failed-run-tag="${run.id}"]`));
  const dialog = page.getByRole('dialog', { name: new RegExp(`${emp.name} · 执行记录`) });
  await dialog.locator('[data-status="failed"]').waitFor();
  assert.ok(!page.url().includes(`/issues/${broken.id}`), '点「运行失败」进了任务详情，没打开执行记录');
  await press(dialog.getByRole('button', { name: '关闭', exact: true }));
  await press(page.locator('[data-filter-chip="failed"]').getByRole('button'));
  await chooseMode('列表');
});

test(acc.case('D-311', '新建任务没有「取消」，关掉即存草稿；再打开顶部写「已恢复上次没提交的草稿」，两种模式各自可丢弃'), async () => {
  const space = await createSpace();
  await createEmployee(space); // 数字员工模式要有人可选
  await go(page, `#/team/${space.id}/issues`);
  const agentDialog = () => page.getByRole('dialog', { name: '用数字员工创建' });
  const restored = (dialog) => dialog.getByText('已恢复上次没提交的草稿', { exact: true });
  try {
    await press(newIssueButton());
    const title = accName('issue');
    await createDialog().getByLabel('标题', { exact: true }).fill(title);
    assert.equal(await createDialog().getByRole('button', { name: '取消', exact: true }).count(), 0, '新建任务还有「取消」');
    assert.equal(await restored(createDialog()).count(), 0, '没有草稿时也写着已恢复');
    await press(createDialog().getByRole('button', { name: '关闭', exact: true }));
    await createDialog().waitFor({ state: 'detached' });

    await press(newIssueButton());
    await restored(createDialog()).waitFor();
    assert.equal(await createDialog().getByLabel('标题', { exact: true }).inputValue(), title, '关掉再打开草稿标题没了');
    await press(createDialog().getByRole('button', { name: '丢弃草稿', exact: true }));
    await restored(createDialog()).waitFor({ state: 'detached' });

    await press(createDialog().getByRole('button', { name: '用数字员工创建', exact: true }));
    await agentDialog().getByRole('button', { name: '由谁创建', exact: true }).waitFor();
    assert.equal(await agentDialog().getByRole('button', { name: '取消', exact: true }).count(), 0, '用数字员工创建还有「取消」');
    await press(agentDialog().getByRole('textbox', { name: /^告诉数字员工要做什么/ }));
    await page.keyboard.type(`记一条跟进：${accName('quick')}`);
    await page.keyboard.press('Escape');
    await agentDialog().waitFor({ state: 'detached' });

    await press(newIssueButton());
    await restored(agentDialog()).waitFor();
    await press(agentDialog().getByRole('button', { name: '丢弃草稿', exact: true }));
    await restored(agentDialog()).waitFor({ state: 'detached' });
    assert.equal((await agentDialog().getByRole('textbox', { name: /^告诉数字员工要做什么/ }).innerText()).trim(), '', '丢弃后那段话还在');
    await press(agentDialog().getByRole('button', { name: '关闭', exact: true }));
  } finally {
    await page.evaluate(() => localStorage.setItem('beatrice.team.createIssueMode', 'manual'));
  }
});

test(acc.case('D-312', '动态合并两次不同的状态变更时写出中间经过的状态'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { status: 'todo' });
  await api('PATCH', `/team/v1/issues/${issue.id}`, { body: { status: 'in_progress' } });
  await api('PATCH', `/team/v1/issues/${issue.id}`, { body: { status: 'backlog' } });
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  const status = page.locator('[data-activity="status_changed"]');
  await status.getByText('把状态从「待办」改为「待规划」（中间经过「进行中」）').waitFor();
  assert.equal(await status.count(), 1, '两次改状态没有合成一行');
});

test(acc.case('D-313', '新建任务描述：空段落里再回车不多出空段，存下来和弹窗里一样是两段'), async () => {
  const space = await createSpace();
  await go(page, `#/team/${space.id}/issues`);
  await press(newIssueButton());
  const dialog = createDialog();
  const title = accName('issue');
  await dialog.getByLabel('标题', { exact: true }).fill(title);
  const editor = dialog.getByRole('textbox', { name: '添加描述（支持 Markdown）…', exact: true });
  await press(editor);
  await page.keyboard.type('第一段');
  for (let i = 0; i < 3; i++) await page.keyboard.press('Enter');
  await page.keyboard.type('第二段');
  assert.equal(await editor.locator('p').count(), 2, '描述里多出了空段');
  assert.equal(await editor.evaluate((el) => getComputedStyle(el).fontSize), '15px', '描述正文不是 15px');
  await press(dialog.getByRole('button', { name: '创建任务', exact: true }));
  await dialog.waitFor({ state: 'detached' });
  const [created] = await until(async () => {
    const list = await findIssues(space, title);
    return list.length && list;
  }, `任务「${title}」没建出来`);
  assert.equal(created.description, '第一段\n\n第二段', '存下来的描述不对');
});

test(acc.case('D-324', '任务页工具栏：视图是带文字的下拉（底部「保存当前视图…」）、搜索是放大镜按 / 展开；空空间页头有「新建任务」；删除任务后提示「已删除」'), async () => {
  const space = await createSpace();
  await go(page, `#/team/${space.id}/issues`);
  const main = page.getByRole('main');
  await main.getByText('还没有任务', { exact: true }).waitFor();
  assert.equal(await newIssueButton().count(), 1, '空空间的任务页「新建任务」不是只有页头一个');

  const issue = await createIssue(space, {});
  await go(page, `#/team/${space.id}/my-issues`);
  await go(page, `#/team/${space.id}/issues`);
  const row = page.locator(`[data-issue-id="${issue.id}"]`);
  await row.waitFor();
  assert.equal(await page.getByRole('radio', { name: '看板', exact: true }).count(), 0, '工具栏上还平铺着视图图标');
  await viewMenu().click();
  for (const name of ['看板', '列表', '表格', '泳道', '甘特']) await page.getByRole('menuitemradio', { name, exact: true }).waitFor();
  assert.deepEqual((await page.getByRole('menuitemradio').allInnerTexts()).map((t) => t.trim()), ['看板', '列表', '表格', '泳道', '甘特'], '视图下拉的顺序不是看板、列表、表格、泳道、甘特');
  await page.getByRole('menuitem', { name: '保存当前视图…', exact: true }).waitFor();
  await press(page.getByRole('menuitemradio', { name: '看板', exact: true }));
  await page.getByRole('button', { name: '视图：看板', exact: true }).waitFor();
  await chooseMode('列表');

  const search = page.getByRole('textbox', { name: '搜索标题或编号', exact: true });
  assert.equal(await search.count(), 0, '搜索框没收成放大镜');
  await page.keyboard.press('/');
  await search.waitFor();
  await search.fill('acc-没有这条任务');
  await row.waitFor({ state: 'detached' });
  await search.press('Escape');
  await search.waitFor({ state: 'detached' });
  await row.waitFor();

  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await press(page.getByRole('button', { name: '更多操作', exact: true }));
  await press(page.getByRole('menuitem', { name: '删除任务', exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }));
  await page.getByText(`已删除 ${issue.identifier}`, { exact: true }).waitFor();
  assert.ok(!page.url().includes(issue.id), '删除后没有回到任务页');
});

test(acc.case('D-337', '保存的视图在视图下拉里、工具栏不多一组页签；搜索时只列命中的状态分组；「显示」里是开关'), async () => {
  const space = await createSpace();
  const todo = await createIssue(space, { status: 'todo' });
  const doing = await createIssue(space, { status: 'in_progress' });
  const name = accName('view');
  const view = await api('POST', `/team/v1/spaces/${space.id}/issue-views`, {
    body: { name, shared: false, config: { scope: 'issues', mode: 'board' } },
  });
  cleanups.unshift(() => api('DELETE', `/team/v1/issue-views/${view.id}`));
  await go(page, `#/team/${space.id}/issues`);
  await page.locator(`[data-issue-id="${todo.id}"]`).waitFor();
  assert.equal(await page.getByRole('tab', { name: '全部任务', exact: true }).count(), 0, '工具栏上又多出「全部任务」页签');
  assert.equal(await page.getByRole('tab', { name, exact: true }).count(), 0, '保存的视图还是工具栏上的页签');

  await viewMenu().click();
  await page.getByRole('menuitemradio', { name: '全部任务', exact: true }).waitFor();
  await press(page.getByRole('menuitemradio', { name, exact: true }));
  await page.getByRole('button', { name: '视图：看板', exact: true }).waitFor();
  assert.ok((await viewMenu().textContent()).includes(name), '视图按钮上没写当前视图名');
  await viewMenu().click();
  await page.getByRole('menuitem', { name: '保存当前视图…', exact: true }).waitFor();
  await page.getByRole('menuitem', { name: '管理视图…', exact: true }).waitFor();
  await press(page.getByRole('menuitemradio', { name: '全部任务', exact: true }));
  await until(async () => !page.url().includes('view='), '选「全部任务」后还停在保存的视图上');
  await chooseMode('列表');

  const search = page.getByRole('textbox', { name: '搜索标题或编号', exact: true });
  await page.keyboard.press('/');
  await search.fill(todo.title);
  await page.locator(`[data-issue-id="${doing.id}"]`).waitFor({ state: 'detached' });
  await page.locator('section[data-status="todo"]').locator(`[data-issue-id="${todo.id}"]`).waitFor();
  for (const status of ['backlog', 'in_progress', 'done'])
    assert.equal(await page.locator(`section[data-status="${status}"]`).count(), 0, `搜索时还列着没有命中的「${status}」分组`);
  await search.press('Escape');
  await page.locator(`[data-issue-id="${doing.id}"]`).waitFor();

  await press(page.getByRole('button', { name: '显示', exact: true }));
  await page.getByRole('switch', { name: '显示子任务', exact: true }).waitFor();
  assert.equal(await page.locator('[data-radix-popper-content-wrapper] input[type="checkbox"]').count(), 0, '「显示」里还有浏览器自带的复选框');
  await page.keyboard.press('Escape');
});

test(acc.case('D-341', '看板右边还有列时右缘是圆形「›」，不盖住列头的「+」；点一次滚一列，滚到最右后左缘出「‹」，也是一次一列'), async () => {
  const space = await createSpace();
  const todo = await createIssue(space, { status: 'todo' });
  await go(page, `#/team/${space.id}/issues`);
  await page.locator(`[data-issue-id="${todo.id}"]`).waitFor();
  try {
    await chooseMode('看板');
    await page.getByRole('menu').waitFor({ state: 'detached' }); // 视图菜单收起动画还盖在看板右上角
    const board = page.locator('div[aria-label="看板"]');
    await board.locator(`[data-issue-id="${todo.id}"]`).waitFor();
    // 看得见的每一列：列头「+」中心点上就是它自己，没被别的按钮盖住
    const covered = await board.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return [...el.querySelectorAll('section header button[aria-label^="在「"]')]
        .filter((b) => {
          const r = b.getBoundingClientRect();
          if (r.left < box.left || r.right > box.right) return false;
          return !b.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
        })
        .map((b) => b.getAttribute('aria-label'));
    });
    assert.deepEqual(covered, [], `列头的「+」被盖住：${covered}`);

    const more = page.getByTestId('board-more');
    const back = page.getByTestId('scroll-left');
    if (!(await board.evaluate((el) => el.scrollWidth > el.clientWidth + 1))) {
      assert.equal(await more.count(), 0, '所有列都放得下时还有「›」');
      return; // 窗口够宽，后半段由组件单测覆盖
    }
    await more.waitFor();
    assert.equal(await more.locator('xpath=ancestor::header').count(), 0, '「›」还在列头里');
    assert.match(await more.getAttribute('title'), /^(还有 \d+ 列：|向右滚动$)/, '「›」的悬停提示不对');
    assert.equal(await back.count(), 0, '还在最左边就有「‹」');
    // 一次一列：每点一下滚动的距离不超过一列宽（最宽一列 + 列间距 12px，留 4px 余量），点到头「›」消失
    const step = await board.evaluate((el) => Math.max(...[...el.querySelectorAll(':scope > *')].map((c) => c.getBoundingClientRect().width)) + 16);
    const settled = async () => {
      let prev = -1;
      return until(async () => {
        const x = await board.evaluate((el) => el.scrollLeft);
        const still = x === prev;
        prev = x;
        if (!still) await page.waitForTimeout(150);
        return still && { x };
      }, '看板一直在滚');
    };
    let { x } = await settled();
    let clicks = 0;
    while (await more.count()) {
      assert.ok(++clicks <= 12, '点了 12 次「›」还没滚到最右');
      await more.click(); // 真实点击：被盖住会点不到
      const now = (await settled()).x;
      assert.ok(now > x, '点「›」后看板没往右滚');
      assert.ok(now - x <= step, `点一次「›」滚了 ${now - x}px，超过一列（${step}px）`);
      x = now;
    }
    assert.ok(await board.evaluate((el) => el.scrollLeft + el.clientWidth >= el.scrollWidth - 1), '「›」没了但看板没到最右');
    await back.waitFor();
    clicks = 0;
    while (await back.count()) {
      assert.ok(++clicks <= 12, '点了 12 次「‹」还没回到最左');
      await back.click();
      const now = (await settled()).x;
      assert.ok(now < x, '点「‹」后看板没往左滚');
      assert.ok(x - now <= step, `点一次「‹」滚了 ${x - now}px，超过一列（${step}px）`);
      x = now;
    }
    assert.ok(x <= 1, '「‹」没了但看板没回到最左');
  } finally {
    await chooseMode('列表');
  }
});

test(acc.case('D-342', '新建任务两种模式共用一份草稿：丢弃一起清掉，恢复时写保存时间；没写字的草稿不记状态'), async () => {
  const space = await createSpace();
  await createEmployee(space); // 数字员工模式要有人可选
  await go(page, `#/team/${space.id}/issues`);
  const agentDialog = () => page.getByRole('dialog', { name: '用数字员工创建' });
  const promptBox = () => agentDialog().getByRole('textbox', { name: /^告诉数字员工要做什么/ });
  const restored = (dialog) => dialog.getByText('已恢复上次没提交的草稿', { exact: true });
  try {
    await press(newIssueButton());
    const title = accName('issue');
    await createDialog().getByLabel('标题', { exact: true }).fill(title);
    await press(createDialog().getByRole('button', { name: '用数字员工创建', exact: true }));
    await until(async () => (await promptBox().innerText()).includes(title), '切到数字员工模式后那段话里没有刚填的标题');
    await page.keyboard.press('Escape');
    await agentDialog().waitFor({ state: 'detached' });

    await press(newIssueButton());
    await restored(agentDialog()).waitFor();
    await agentDialog().getByText(/^· .+保存$/).waitFor();
    await press(agentDialog().getByRole('button', { name: '丢弃草稿', exact: true }));
    await restored(agentDialog()).waitFor({ state: 'detached' });
    assert.equal((await promptBox().innerText()).trim(), '', '丢弃后那段话还在');
    await press(agentDialog().getByRole('button', { name: '切换到手动填写', exact: true }));
    assert.equal(await createDialog().getByLabel('标题', { exact: true }).inputValue(), '', '在数字员工模式丢弃草稿后，手动那边的标题还在');
    await page.keyboard.press('Escape');
    await createDialog().waitFor({ state: 'detached' });
    await press(newIssueButton());
    assert.equal(await restored(createDialog()).count(), 0, '丢弃后再打开又写着已恢复');

    const status = createDialog().getByRole('button', { name: '状态', exact: true });
    await press(status);
    await press(page.getByRole('option', { name: /^已完成/ }));
    await until(async () => (await status.innerText()).includes('已完成'), '状态没选上「已完成」');
    await press(createDialog().getByRole('button', { name: '关闭', exact: true }));
    await createDialog().waitFor({ state: 'detached' });
    await press(newIssueButton());
    await until(async () => (await status.innerText()).includes('待办'), '没写字的草稿把上次选的「已完成」带到了下一次');
    await press(createDialog().getByRole('button', { name: '关闭', exact: true }));
  } finally {
    await page.evaluate(() => localStorage.setItem('beatrice.team.createIssueMode', 'manual'));
  }
});

test(acc.case('D-351', '新建任务：另一种模式里写的草稿不自动填进来，顶部提示条「有一份未提交的草稿」点「恢复」才带进描述'), async () => {
  const space = await createSpace();
  await createEmployee(space); // 数字员工模式要有人可选
  await go(page, `#/team/${space.id}/issues`);
  const agentDialog = () => page.getByRole('dialog', { name: '用数字员工创建' });
  const promptBox = () => agentDialog().getByRole('textbox', { name: /^告诉数字员工要做什么/ });
  const description = () => createDialog().getByRole('textbox', { name: /^添加描述/ });
  const pending = () => createDialog().getByText(/^有一份未提交的草稿（.+）$/);
  const restored = (dialog) => dialog.getByText('已恢复上次没提交的草稿', { exact: true });
  const text = `记一条跟进：${accName('quick')}`;
  try {
    await press(newIssueButton());
    await press(createDialog().getByRole('button', { name: '用数字员工创建', exact: true }));
    await press(promptBox());
    await page.keyboard.type(text);
    await page.keyboard.press('Escape');
    await agentDialog().waitFor({ state: 'detached' });

    // 恢复出来的那段话一个字没改就切到手动：不带进描述，顶部换成提示条
    await press(newIssueButton());
    await restored(agentDialog()).waitFor();
    await press(agentDialog().getByRole('button', { name: '切换到手动填写', exact: true }));
    await pending().waitFor();
    assert.equal(await restored(createDialog()).count(), 0, '提示条和「已恢复」同时出现');
    assert.equal((await description().innerText()).trim(), '', '恢复的那段话被自动填进了描述');
    await press(createDialog().getByRole('button', { name: '关闭', exact: true }));
    await createDialog().waitFor({ state: 'detached' });

    // 手动模式打开、字只在数字员工模式那边：还是提示条；点「恢复」才带进描述
    await press(newIssueButton());
    await pending().waitFor();
    assert.equal((await description().innerText()).trim(), '', '打开时那段话被自动填进了描述');
    await press(createDialog().getByRole('button', { name: '恢复', exact: true }));
    await pending().waitFor({ state: 'detached' });
    await until(async () => (await description().innerText()).includes(text), '点「恢复」后描述里没有那段话');
    await press(createDialog().getByRole('button', { name: '丢弃草稿', exact: true }));
    await press(createDialog().getByRole('button', { name: '关闭', exact: true }));
    await createDialog().waitFor({ state: 'detached' });
  } finally {
    await page.evaluate(() => localStorage.setItem('beatrice.team.createIssueMode', 'manual'));
  }
});

/** 经接口把这个团队空间里还在排队 / 运行的运行都停掉 */
async function stopActiveRuns(space) {
  const runs = await api('GET', `/team/v1/spaces/${space.id}/runs?status=active&limit=500`);
  for (const r of runs) await api('POST', `/team/v1/runs/${r.id}/cancel`);
}

async function latestRun(issue) {
  const runs = await api('GET', `/team/v1/issues/${issue.id}/runs`);
  return [...runs].sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
}

test(acc.case('D-355', '运行状态胶囊点开：工作中列出谁在做哪条、运行失败列出哪条，点行进详情；计数跟着筛选走'), weekly, async () => {
  const space = await createSpace();
  const failer = await createEmployee(space);
  const worker = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', instructions: '收到任何任务都先用 Bash 执行 `sleep 120`，结束后只回复 OK，不做别的。' },
  });
  cleanups.unshift(async () => {
    await admin('admin_operator_node_data_cleanup', { name: worker.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: worker.username });
  });
  cleanups.unshift(() => stopActiveRuns(space));
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await api('POST', `/team/v1/projects/${project.id}/resources`, {
    body: { kind: 'awb', ref: { source: 'git', git_url: 'https://acc-unreachable.invalid/acc/broken.git' } },
  });
  const broken = await createIssue(space, { status: 'todo', priority: 'high', project_id: project.id, assignee_type: 'employee', assignee_id: failer.id });
  const failedRun = await until(async () => {
    const run = await latestRun(broken);
    return run && ['completed', 'failed', 'cancelled'].includes(run.status) && run;
  }, '运行没有结束', 300_000);
  assert.equal(failedRun.status, 'failed', `仓库拉不下来，运行却是 ${failedRun.status}`);
  const busy = await createIssue(space, { status: 'todo', assignee_type: 'employee', assignee_id: worker.id });
  await until(async () => (await latestRun(busy))?.status === 'running', '第二位数字员工的运行没开始', 300_000);

  await go(page, `#/team/${space.id}/issues`);
  const main = page.getByRole('main');
  const chip = main.getByRole('button', { name: '1 工作中 · 1 失败', exact: true });
  await chip.waitFor();
  assert.equal(await chip.getByTestId('runs-avatars').locator('[data-avatar="employee"]').count(), 1, '胶囊上的头像不是一个');
  await chip.click();
  const popover = page.getByRole('dialog', { name: '运行状态' });
  const workingRow = popover.locator('[data-run-row="working"]');
  await workingRow.filter({ hasText: busy.identifier }).waitFor();
  const workingText = await workingRow.innerText();
  assert.ok(workingText.includes(worker.name) && workingText.includes(busy.title), `「工作中」那一行没写员工和任务：${workingText}`);
  assert.equal(await workingRow.locator('[title^="已运行 "]').count(), 1, '「工作中」那一行没写已运行多久');
  const failedRow = popover.locator('[data-run-row="failed"]');
  assert.ok((await failedRow.innerText()).includes(broken.identifier), '「运行失败」那一行不是失败的任务');
  await press(failedRow.getByRole('button', { name: '执行记录', exact: true }));
  const transcript = page.getByRole('dialog', { name: new RegExp(`${failer.name} · 执行记录`) });
  await transcript.locator('[data-status="failed"]').waitFor();
  await press(transcript.getByRole('button', { name: '关闭', exact: true }));
  if (await popover.isVisible()) await page.keyboard.press('Escape');
  await popover.waitFor({ state: 'detached' });
  await chip.click();
  await press(workingRow.filter({ hasText: busy.identifier }));
  await until(async () => page.url().includes(`/issues/${busy.id}`), '点「工作中」那一行没进任务详情');

  await go(page, `#/team/${space.id}/issues`);
  await page.locator(`[data-issue-id="${busy.id}"]`).waitFor();
  await press(page.getByRole('button', { name: '筛选', exact: true }));
  await press(page.getByRole('button', { name: '优先级', exact: true }));
  await press(page.getByRole('option', { name: '高', exact: true }));
  await page.keyboard.press('Escape');
  await page.locator(`[data-issue-id="${busy.id}"]`).waitFor({ state: 'detached' });
  await main.getByRole('button', { name: '1 失败 · 当前筛选', exact: true }).waitFor();
  assert.equal(await main.getByRole('button', { name: /工作中/ }).count(), 0, '筛掉了在工作的任务，胶囊还写着工作中');
  await press(page.locator('[data-filter-chip="priority"]').getByRole('button'));
});

test(acc.case('D-356', '删个人视图的确认框写「删除后无法恢复」，删共享视图仍写「会对所有能看到它的人删除」'), async () => {
  const space = await createSpace();
  await createIssue(space, { status: 'todo' });
  const view = async (shared) => {
    const v = await api('POST', `/team/v1/spaces/${space.id}/issue-views`, {
      body: { name: accName('view'), shared, config: { scope: 'issues', mode: 'list' } },
    });
    cleanups.unshift(() => api('DELETE', `/team/v1/issue-views/${v.id}`));
    return v;
  };
  const personal = await view(false);
  const shared = await view(true);
  await go(page, `#/team/${space.id}/issues`);
  await viewMenu().click();
  await press(page.getByRole('menuitem', { name: '管理视图…', exact: true }));
  const manage = page.getByRole('dialog', { name: '管理视图' });
  for (const [v, text] of [
    [personal, `「${personal.name}」删除后无法恢复。`],
    [shared, `「${shared.name}」会对所有能看到它的人删除。`],
  ]) {
    await press(manage.locator(`[data-view-id="${v.id}"]`).getByRole('button', { name: '删除', exact: true }));
    const confirm = page.getByRole('alertdialog');
    await confirm.getByText(text, { exact: true }).waitFor();
    await press(confirm.getByRole('button', { name: '取消', exact: true }));
    await confirm.waitFor({ state: 'detached' });
  }
  await manage.locator(`[data-view-id="${personal.id}"]`).waitFor();
  await manage.locator(`[data-view-id="${shared.id}"]`).waitFor();
  await press(manage.getByRole('button', { name: '关闭', exact: true }));
});

test(acc.case('D-357', 'Esc 关掉写了字的新建任务提示「已存为草稿」，丢弃后再关不提示'), async () => {
  const space = await createSpace();
  await go(page, `#/team/${space.id}/issues`);
  await page.evaluate(() => localStorage.setItem('beatrice.team.createIssueMode', 'manual'));
  const saved = page.getByText('已存为草稿，下次新建时带出来', { exact: true });
  await press(newIssueButton());
  await createDialog().getByLabel('标题', { exact: true }).fill(accName('issue'));
  await page.keyboard.press('Escape');
  await createDialog().waitFor({ state: 'detached' });
  await saved.waitFor();
  await saved.waitFor({ state: 'detached' });

  await press(newIssueButton());
  await press(createDialog().getByRole('button', { name: '丢弃草稿', exact: true }));
  await page.keyboard.press('Escape');
  await createDialog().waitFor({ state: 'detached' });
  await page.waitForTimeout(500);
  assert.equal(await saved.count(), 0, '丢弃草稿后关掉还提示已存为草稿');
});

test(acc.case('D-2043', '「在工作」存进视图：运行胶囊里点「只看这些」筛出在跑的任务，存成视图后切走再回来还在，服务端 config 里有 working'), weekly, async () => {
  const space = await createSpace();
  const worker = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', instructions: '收到任何任务都先用 Bash 执行 `sleep 120`，结束后只回复 OK，不做别的。' },
  });
  cleanups.unshift(async () => {
    await admin('admin_operator_node_data_cleanup', { name: worker.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: worker.username });
  });
  cleanups.unshift(() => stopActiveRuns(space));
  const idle = await createIssue(space, { status: 'todo' });
  const busy = await createIssue(space, { status: 'todo', assignee_type: 'employee', assignee_id: worker.id });
  await until(async () => (await latestRun(busy))?.status === 'running', '数字员工没开始运行', 300_000);

  await go(page, `#/team/${space.id}/issues`);
  const main = page.getByRole('main');
  await press(main.getByRole('button', { name: /1 工作中/ }));
  const popover = page.getByRole('dialog', { name: '运行状态' });
  await press(popover.locator('section[aria-label="工作中"]').getByRole('button', { name: '只看这些', exact: true }));
  await page.keyboard.press('Escape');
  await page.locator(`[data-issue-id="${busy.id}"]`).waitFor();
  await page.locator(`[data-issue-id="${idle.id}"]`).waitFor({ state: 'detached' });
  await page.locator('[data-filter-chip="working"]').waitFor();

  const name = accName('view');
  await press(page.getByRole('button', { name: /^视图：/ }));
  await press(page.getByRole('menuitem', { name: '保存当前视图…', exact: true }));
  const dialog = page.getByRole('dialog', { name: '保存视图' });
  await dialog.getByRole('textbox', { name: '视图名称' }).fill(name);
  await press(dialog.getByRole('button', { name: '保存', exact: true }));
  await until(async () => page.url().includes('view='), '保存后地址没带上视图');

  await press(page.getByRole('button', { name: /^视图：/ }));
  await press(page.getByRole('menuitemradio', { name: '全部任务', exact: true }));
  await page.locator('[data-filter-chip="working"]').waitFor({ state: 'detached' });
  await page.locator(`[data-issue-id="${idle.id}"]`).waitFor();

  await press(page.getByRole('button', { name: /^视图：/ }));
  await press(page.getByRole('menuitemradio', { name, exact: true }));
  await page.locator('[data-filter-chip="working"]').waitFor();
  await page.locator(`[data-issue-id="${idle.id}"]`).waitFor({ state: 'detached' });
  await page.locator(`[data-issue-id="${busy.id}"]`).waitFor();

  const views = await api('GET', `/team/v1/spaces/${space.id}/issue-views`);
  const saved = views.find((v) => v.name === name);
  assert.equal(saved?.config?.filters?.working, true, `服务端视图没存「在工作」：${JSON.stringify(saved?.config)}`);
});

test(acc.case('D-2046', '保存的视图带「在工作」：打开时工具栏的「数字员工工作中」是按下的，关掉存回去后服务端没有这个筛选'), async () => {
  const space = await createSpace();
  const view = await api('POST', `/team/v1/spaces/${space.id}/issue-views`, {
    body: { name: accName('view'), config: { scope: 'issues', mode: 'list', filters: { working: true } } },
  });
  await go(page, `#/team/${space.id}/issues?view=${view.id}`);
  const toggle = page.getByRole('button', { name: /数字员工工作中 0/ });
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute('aria-pressed'), 'true', '打开保存的视图后「在工作」没按下');
  await page.locator('[data-filter-chip="working"]').waitFor();

  await press(toggle);
  await until(async () => (await toggle.getAttribute('aria-pressed')) === 'false', '点了「在工作」没关掉');
  await press(page.getByRole('button', { name: '保存', exact: true }));
  await until(async () => {
    const saved = (await api('GET', `/team/v1/spaces/${space.id}/issue-views`)).find((v) => v.id === view.id);
    return saved && saved.config?.filters?.working === undefined;
  }, '服务端视图还带着「在工作」');
});

test(acc.case('D-2059', '从项目里任务的右键「创建子任务」连续创建：开「继续创建」建第一条后，预填的项目、状态「进行中」、父任务留着，标题清空；第二条同样挂在这些字段下'), async () => {
  const space = await createSpace();
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  const parent = await createIssue(space, { status: 'todo', project_id: project.id });
  const kidsOf = async () => (await api('GET', `/team/v1/spaces/${space.id}/issues?parent_id=${parent.id}`)).issues;
  await go(page, `#/team/${space.id}/issues`);
  await page.locator(`[data-issue-id="${parent.id}"]`).first().click({ button: 'right' });
  await press(page.getByRole('menu').last().getByRole('menuitem', { name: '创建子任务', exact: true }));
  const dialog = createDialog();
  await dialog.waitFor();
  await press(dialog.getByRole('button', { name: '待办', exact: true }));
  await press(page.getByRole('option', { name: '进行中', exact: true }));
  await press(dialog.getByRole('switch', { name: '继续创建' }));

  const first = accName('first');
  const second = accName('second');
  await dialog.getByLabel('标题', { exact: true }).fill(first);
  await press(dialog.getByRole('button', { name: '创建任务', exact: true }));
  await until(async () => (await dialog.getByLabel('标题', { exact: true }).inputValue()) === '', '继续创建：建完标题没清空');
  await dialog.getByLabel('标题', { exact: true }).fill(second);
  await press(dialog.getByRole('button', { name: '创建任务', exact: true }));
  await until(async () => (await kidsOf()).length === 2, '两条子任务没都建出来');
  for (const child of await kidsOf()) {
    assert.equal(child.project_id, project.id, `子任务 ${child.title} 没留住项目`);
    assert.equal(child.status, 'in_progress', `子任务 ${child.title} 没留住状态`);
  }
});

test(acc.case('D-2275', '任务详情顶栏只留「私聊」、在新窗口打开、更多操作；删除在「…」里，订阅按钮和订阅者头像在「动态」标题旁'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
  const header = page.locator('header').filter({ has: page.getByRole('button', { name: '私聊', exact: true }) });
  await header.waitFor();
  for (const name of ['在新窗口打开', '更多操作']) {
    assert.equal(await header.getByRole('button', { name, exact: true }).count(), 1, `顶栏没有「${name}」`);
  }
  for (const name of ['删除任务', '取消订阅', '订阅', '订阅者']) {
    assert.equal(await header.getByRole('button', { name, exact: true }).count(), 0, `顶栏不该再有「${name}」`);
  }
  const activity = page.getByRole('region', { name: '动态', exact: true });
  await activity.getByRole('button', { name: '取消订阅', exact: true }).waitFor();
  await activity.getByRole('button', { name: '订阅者', exact: true }).waitFor();
  await press(header.getByRole('button', { name: '更多操作', exact: true }));
  await page.getByRole('menuitem', { name: '删除任务', exact: true }).waitFor();
  await page.keyboard.press('Escape');
});

// Team · 任务与评论（桌面）：D-214 ~ D-220。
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
async function createEmployee(space, instructions = '只回复 OK，不做别的。') {
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', instructions },
  });
  cleanups.unshift(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  return emp;
}

const createIssue = (space, body) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });
const runsOf = (issue) => api('GET', `/team/v1/issues/${issue.id}/runs`);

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

async function openIssue(space, issue) {
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
}

const composer = () => page.getByRole('textbox', { name: /^写评论/ });


/** 评论框的提及 / 快捷操作弹层在 mousedown 时就选中并关闭（保住输入框焦点），只发这一个事件。 */
async function pick(option) {
  await option.waitFor();
  await option.dispatchEvent('mousedown', { bubbles: true, button: 0 });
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

test(acc.case('D-214', '看板：把卡片拖到另一列即改状态'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { status: 'todo' });
  await go(page, `#/team/${space.id}/issues`);
  await page.getByRole('button', { name: /^视图：/ }).click(); // 视图在下拉里，radix 菜单用真实点击打开
  await press(page.getByRole('menuitemradio', { name: '看板', exact: true }));
  const card = page.locator(`[data-issue-id="${issue.id}"]`);
  const column = page.getByRole('region', { name: '进行中', exact: true });
  // 附着 CDP 时 dragTo 的鼠标序列触发不了原生 HTML5 拖放，按拖放事件派发（共用一个 DataTransfer）
  const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
  await card.dispatchEvent('dragstart', { dataTransfer });
  await column.dispatchEvent('dragover', { dataTransfer });
  await column.dispatchEvent('drop', { dataTransfer });
  await card.dispatchEvent('dragend', { dataTransfer });
  await until(async () => (await api('GET', `/team/v1/issues/${issue.id}`)).status === 'in_progress', '拖到「进行中」后状态没变');
  await column.locator(`[data-issue-id="${issue.id}"]`).waitFor();
});

test(acc.case('D-215', '新建任务派给数字员工：不弹确认框，对话框里一行写建好后会不会开始；待办里建好就有运行，待规划里建好没有'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  await go(page, `#/team/${space.id}/issues`);

  async function createVia(status) {
    const title = accName('issue');
    // 左侧导航也有「新建任务」，这里点的是任务页里的按钮
    await press(page.getByRole('main').getByRole('button', { name: '新建任务', exact: true }));
    const dialog = page.getByRole('dialog', { name: '新建任务' });
    await dialog.getByLabel('标题', { exact: true }).fill(title);
    await press(dialog.getByRole('button', { name: '负责人', exact: true }));
    await press(page.getByRole('option', { name: new RegExp(emp.name) }));
    if (status) {
      await press(dialog.getByRole('button', { name: '状态', exact: true }));
      await press(page.getByRole('option', { name: new RegExp(`^${status}`) }));
      await dialog.getByText(`已指派，放在「${status}」时不会开始工作。`, { exact: true }).waitFor();
    } else {
      await dialog.getByText(`创建后 ${emp.name} 会马上开始工作。`, { exact: true }).waitFor();
    }
    await press(dialog.getByRole('button', { name: '创建任务', exact: true }));
    const { issues } = await until(async () => {
      const r = await api('GET', `/team/v1/spaces/${space.id}/issues?q=${encodeURIComponent(title)}`);
      return r.issues.length && r;
    }, `任务「${title}」没建出来`);
    assert.equal(await page.getByRole('alertdialog').count(), 0, '新建任务还弹了确认框');
    assert.equal(issues[0].assignee_id, emp.id, '负责人不是这个数字员工');
    return issues[0];
  }

  const parked = await createVia('待规划');
  await page.waitForTimeout(1500);
  assert.equal((await runsOf(parked)).length, 0, '建在「待规划」里却建了运行');

  const started = await createVia();
  await until(async () => (await runsOf(started)).length > 0, '建在「待办」里却没有运行');
  for (const r of await runsOf(started)) await api('POST', `/team/v1/runs/${r.id}/cancel`).catch(() => {});
});

test(acc.case('D-216', '评论里 @数字员工：插入结构化提及、显示已排队；回复归在同一线程'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const issue = await createIssue(space, { status: 'backlog' });
  await openIssue(space, issue);

  await composer().fill('');
  await composer().pressSequentially(`请看看 @${emp.name.slice(0, 6)}`);
  await pick(page.getByRole('listbox', { name: '提及' }).getByRole('option', { name: new RegExp(emp.name) }));
  assert.ok((await composer().innerText()).includes(`@${emp.name}`), '评论框里没有 @名字');
  await press(page.getByRole('button', { name: '发送', exact: true }).last());
  await page.getByRole('list', { name: '触发结果' }).getByText(/已排队|已合并/).waitFor();

  const thread = page.locator('[data-thread]').first();
  await thread.getByText(`@${emp.name}`).waitFor();
  await press(thread.getByRole('button', { name: '回复…', exact: true }));
  await thread.getByRole('textbox', { name: '回复…' }).fill('/note acc 回复');
  await press(thread.getByRole('button', { name: '发送', exact: true }));
  await thread.getByText('acc 回复').waitFor();
  const comments = await until(async () => {
    const all = await api('GET', `/team/v1/issues/${issue.id}/comments`);
    return all.some((c) => c.content.includes('acc 回复')) && all;
  }, '回复没发出去');
  const root = comments.find((c) => c.content.includes(`mention://employee/${emp.id}`));
  const reply = comments.find((c) => c.content.includes('acc 回复'));
  assert.equal(reply.thread_root_id, root.id, '回复没有归到同一线程');
  for (const r of await runsOf(issue)) await api('POST', `/team/v1/runs/${r.id}/cancel`).catch(() => {});
});

test(acc.case('D-217', '解决讨论：把回复设为结论后线程折叠为已解决；表情点一次加、再点一次取消'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  const root = await api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content: '/note acc 问题' } });
  const reply = await api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content: '/note acc 结论', parent_id: root.id } });
  await openIssue(space, issue);

  const replyCard = page.locator(`[data-comment-id="${reply.id}"]`);
  await replyCard.hover();
  await replyCard.getByRole('button', { name: '更多', exact: true }).click(); // radix 菜单用真实点击打开
  await press(page.getByRole('menuitem', { name: '设为结论', exact: true }));
  await page.locator(`[data-thread="${root.id}"][data-resolved]`).waitFor();
  await replyCard.getByText('结论', { exact: true }).waitFor();
  const comments = await api('GET', `/team/v1/issues/${issue.id}/comments`);
  assert.equal(comments.find((c) => c.id === root.id).conclusion_comment_id, reply.id);

  const rootCard = page.locator(`[data-comment-id="${root.id}"]`);
  await rootCard.hover();
  await press(rootCard.getByRole('button', { name: '添加表情', exact: true }));
  await press(page.getByRole('button', { name: '👍', exact: true }));
  const chip = rootCard.getByRole('button', { name: /👍\s*1/ });
  await chip.waitFor();
  assert.equal(await chip.getAttribute('aria-pressed'), 'true');
  await press(chip);
  await chip.waitFor({ state: 'detached' });
});

test(acc.case('D-218', '执行日志：运行状态与执行记录实时更新；任何成员可停止，动态里留痕'), weekly, async () => {
  const space = await createSpace();
  // 这一轮要跑得够久，点停止时还在跑（只回 OK 的员工几秒就跑完了）
  const emp = await createEmployee(space, '按任务描述做。');
  const issue = await createIssue(space, {
    status: 'backlog', assignee_type: 'employee', assignee_id: emp.id, description: '先运行 `sleep 120`，结束后回复 OK。',
  });
  await openIssue(space, issue);
  await api('PATCH', `/team/v1/issues/${issue.id}`, { body: { status: 'todo' } });

  const log = page.getByRole('region', { name: '执行日志' });
  const row = log.locator('[data-run-status="running"]');
  await row.waitFor({ timeout: 120_000 });
  await press(row.getByRole('button', { name: '查看记录', exact: true }));
  const dialog = page.getByRole('dialog', { name: new RegExp(`${emp.name} · 执行记录`) });
  await dialog.locator('[data-seq]').first().waitFor({ timeout: 120_000 });
  await press(dialog.getByRole('button', { name: '关闭', exact: true }));

  await press(log.locator('[data-run-status="running"]').getByRole('button', { name: '停止', exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '停止', exact: true }));
  // 停下的运行是最近一次，直接显示在执行日志里
  await log.locator('[data-run-status="cancelled"]').first().waitFor({ timeout: 30_000 });
  await page.locator('[data-activity="run_cancelled"]').getByText(`停止了 ${emp.name} 的运行`).waitFor();
});

test(acc.case('D-219', '插话：数字员工运行中时 @它的评论默认织进当前这一轮，显示已送达'), weekly, async () => {
  const space = await createSpace();
  // 指令不能写「只回复 OK」，否则员工不跑 sleep、这一轮在插话前就结束了；插话在 sleep 结束后的下一步送达
  const emp = await createEmployee(space, '按任务描述做。');
  const issue = await createIssue(space, {
    status: 'todo',
    assignee_type: 'employee',
    assignee_id: emp.id,
    description: '先运行 `sleep 40`，再运行 `sleep 40`，结束后回复 OK。',
  });
  await openIssue(space, issue);
  await page.getByRole('region', { name: '执行日志' }).locator('[data-run-status="running"]').waitFor({ timeout: 120_000 });

  await composer().pressSequentially(`补充一句 @${emp.name.slice(0, 6)}`);
  await pick(page.getByRole('listbox', { name: '提及' }).getByRole('option', { name: new RegExp(emp.name) }));
  const steer = page.getByRole('checkbox', { name: `织进 ${emp.name} 当前这一轮` });
  await steer.waitFor();
  assert.ok(await steer.isChecked(), '「织进当前这一轮」应默认勾选');
  await press(page.getByRole('button', { name: '发送', exact: true }).last());
  await page.getByText('插话：已送达').waitFor({ timeout: 90_000 });
  for (const r of await runsOf(issue)) await api('POST', `/team/v1/runs/${r.id}/cancel`).catch(() => {});
});

test(acc.case('D-220', '我的任务：分配给我、我创建的、我的数字员工和小队各自列出对应任务'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const assigned = await createIssue(space, { assignee_type: 'member', assignee_id: me.userId });
  const mineOnly = await createIssue(space, {});
  const involved = await createIssue(space, { status: 'backlog', assignee_type: 'employee', assignee_id: emp.id });
  await go(page, `#/team/${space.id}/my-issues`);

  const listed = async () =>
    page.locator('[data-issue-id]').evaluateAll((els) => els.map((e) => e.getAttribute('data-issue-id')));
  await page.locator(`[data-issue-id="${assigned.id}"]`).waitFor();
  assert.deepEqual(await listed(), [assigned.id], '「分配给我」应只有分给我的那条');

  await press(page.getByRole('tab', { name: '我创建的', exact: true }));
  await page.locator(`[data-issue-id="${mineOnly.id}"]`).waitFor();
  assert.deepEqual(new Set(await listed()), new Set([assigned.id, mineOnly.id, involved.id]), '「我创建的」应是我建的三条');

  await press(page.getByRole('tab', { name: '我的数字员工和小队', exact: true }));
  // 点页签后上一页签的列表还会留一拍，等它换成这一页签的结果再比
  await page.locator(`[data-issue-id="${mineOnly.id}"]`).waitFor({ state: 'detached' });
  await page.locator(`[data-issue-id="${involved.id}"]`).waitFor();
  assert.deepEqual(await listed(), [involved.id], '「我的数字员工和小队」应只有我的数字员工负责的那条');
});

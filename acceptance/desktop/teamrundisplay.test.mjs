// Team · 任务页的运行显示（桌面）：D-1220 评论串末尾的实时运行块（没有触发评论的运行）；D-1221 被评论叫起来的运行块落在那一串里；
// D-1222 头部「N 个数字员工工作中」徽标；D-1223 执行日志标题的运行合计和「运行记录」弹窗；D-2079 平台发的系统回复不标「运行报错」；D-2082 点头部徽标跳到运行块。
// 团队空间、数字员工、任务、评论经控制面对外接口准备，运行要跑得够久才能看到进行中的样子，收尾停掉运行并删掉。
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
    await page.waitForTimeout(500);
  }
  assert.fail(label);
}

async function openIssue(space, issue) {
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
}

/** 经接口把这个任务上还在排队 / 运行的运行都停掉（已经结束的忽略） */
async function stopRuns(issue) {
  for (const r of await runsOf(issue)) {
    if (['queued', 'dispatched', 'running', 'waiting_local_directory'].includes(r.status)) await api('POST', `/team/v1/runs/${r.id}/cancel`).catch(() => {});
  }
}

const SLEEP = '先运行 `sleep 120`，结束后回复 OK。';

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


test(acc.case('D-1220', '数字员工被指派后运行中：时间线末尾出现「<名字> 的运行」块，用时每秒走，展开看步骤，停止后块消失'), weekly, async () => {
  const space = await createSpace();
  const emp = await createEmployee(space, '按任务描述做。');
  const issue = await createIssue(space, { status: 'backlog', assignee_type: 'employee', assignee_id: emp.id, description: SLEEP });
  try {
    await openIssue(space, issue);
    await api('PATCH', `/team/v1/issues/${issue.id}`, { body: { status: 'todo' } });

    const block = page.getByRole('region', { name: `${emp.name} 的运行`, exact: true });
    await block.waitFor({ timeout: 120_000 });
    await page.locator('[data-inline-run][data-inline-status="running"]').waitFor({ timeout: 120_000 });
    const timer = block.locator('[data-inline-timer]');
    const before = (await timer.innerText()).trim();
    await until(async () => (await timer.innerText()).trim() !== before, '用时没有走', 10_000);

    await press(block.getByRole('button', { name: /^查看执行过程/ }));
    await block.locator('[data-inline-steps] [data-seq]').first().waitFor({ timeout: 120_000 });
    await block.getByRole('button', { name: /^打开完整日志/ }).waitFor();

    await press(block.getByRole('button', { name: '停止', exact: true }));
    await press(page.getByRole('alertdialog').getByRole('button', { name: '停止', exact: true }));
    await page.locator('[data-inline-run]').waitFor({ state: 'detached', timeout: 60_000 });
    await until(async () => (await runsOf(issue)).every((r) => r.status === 'cancelled'), '运行没有停下', 60_000);
  } finally {
    await stopRuns(issue);
  }
});

test(acc.case('D-1221', '评论里 @数字员工把它叫起来：运行块出现在这条评论所在的那一串里（回复框上方），运行停止后消失'), weekly, async () => {
  const space = await createSpace();
  const emp = await createEmployee(space, '按任务描述做。');
  const issue = await createIssue(space, { status: 'backlog', assignee_type: 'employee', assignee_id: emp.id, description: SLEEP });
  try {
    const root = await api('POST', `/team/v1/issues/${issue.id}/comments`, {
      body: { content: `[@${emp.name}](mention://employee/${emp.id}) 按任务描述做。` },
    });
    const run = await until(async () => (await runsOf(issue))[0], '评论 @ 之后没有运行', 60_000);
    assert.equal(run.trigger_comment_id, root.id, '运行不是这条评论叫起来的，这条用例的前提不成立');
    await openIssue(space, issue);

    const thread = page.locator(`[data-thread="${root.id}"]`);
    const block = thread.getByRole('region', { name: `${emp.name} 的运行`, exact: true });
    await block.waitFor({ timeout: 120_000 });
    assert.equal(await page.locator('[data-inline-run]').count(), 1, '运行块不止一个');
    assert.equal(await page.locator('[data-inline-runs-loose]').count(), 0, '有触发评论的运行被放到了时间线末尾');

    await api('POST', `/team/v1/runs/${run.id}/cancel`);
    await page.locator('[data-inline-run]').waitFor({ state: 'detached', timeout: 60_000 });
  } finally {
    await stopRuns(issue);
  }
});

test(acc.case('D-1222', '数字员工在任务上工作时，任务头部出现徽标，鼠标移上去看到它的名字；运行停止后徽标消失'), weekly, async () => {
  const space = await createSpace();
  const emp = await createEmployee(space, '按任务描述做。');
  const issue = await createIssue(space, { status: 'backlog', assignee_type: 'employee', assignee_id: emp.id, description: SLEEP });
  try {
    await openIssue(space, issue);
    const chip = page.getByTestId('agent-activity-chip');
    assert.equal(await chip.count(), 0, '没有运行时头部不该有徽标');
    await api('PATCH', `/team/v1/issues/${issue.id}`, { body: { status: 'todo' } });
    await chip.waitFor({ timeout: 120_000 });
    await chip.hover();
    await page.locator(`[data-activity-row="${emp.id}"]`).getByText(emp.name, { exact: true }).waitFor();
    assert.equal(await page.getByRole('region', { name: '执行日志' }).count(), 1, '执行日志区不见了');

    await stopRuns(issue);
    await chip.waitFor({ state: 'detached', timeout: 60_000 });
  } finally {
    await stopRuns(issue);
  }
});

test(acc.case('D-1223', '执行日志标题写「N 次运行」，点它打开「运行记录」弹窗：三项合计、按次 / 累计两种视图、每次运行一行'), weekly, async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const issue = await createIssue(space, { status: 'todo', assignee_type: 'employee', assignee_id: emp.id });
  try {
    const first = await until(async () => (await runsOf(issue))[0], '派活后没有运行', 60_000);
    await api('POST', `/team/v1/runs/${first.id}/cancel`).catch(() => {}); // 已经跑完了就不用停
    await until(async () => (await runsOf(issue)).every((r) => ['completed', 'failed', 'cancelled'].includes(r.status)), '运行没结束', 120_000);
    await openIssue(space, issue);

    const log = page.getByRole('region', { name: '执行日志' });
    const total = log.locator('[data-runs-total]');
    await total.waitFor();
    assert.match((await total.innerText()).trim(), /^1 次运行/, '执行日志标题没有写运行合计');
    await log.locator('[data-run-totals]').waitFor();
    await press(total);

    const dialog = page.getByRole('dialog', { name: '运行记录', exact: true });
    await dialog.waitFor();
    for (const id of ['spent', 'tokens', 'agent', 'elapsed', 'runs']) await dialog.locator(`[data-stat="${id}"]`).waitFor();
    await dialog.locator(`[data-timeline-run="${first.id}"]`).waitFor();
    await dialog.locator('[data-view-panel="runs"]').waitFor();
    const cumulative = dialog.getByRole('button', { name: '累计', exact: true });
    await press(cumulative);
    assert.equal(await cumulative.getAttribute('aria-pressed'), 'true');
    await dialog.locator('[data-view-panel="cumulative"]').waitFor();
    await press(dialog.getByRole('button', { name: '按次', exact: true }));
    await dialog.locator('[data-view-panel="runs"]').waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
  } finally {
    await stopRuns(issue);
  }
});

test(acc.case('D-2079', '成员 @ 一个不存在的数字员工，评论下的系统回复「以下 @ 没有触发」照普通评论显示：不标「运行报错」，正文直接看得到'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  const posted = await api('POST', `/team/v1/issues/${issue.id}/comments`, {
    body: { content: `[@${accName('ghost')}](mention://employee/acc-nobody) 看一下` },
  });
  const reply = (await api('GET', `/team/v1/issues/${issue.id}/comments`)).find((c) => c.parent_id === posted.id);
  assert.ok(reply && reply.author_type === 'system', `没有系统回复: ${JSON.stringify(reply)}`);
  await openIssue(space, issue);
  const body = page.locator(`[data-comment-content="${reply.id}"]`);
  await body.waitFor();
  assert.match(await body.innerText(), /以下 @ 没有触发/);
  const card = page.locator('[data-comment-header]').filter({ has: page.getByText('系统', { exact: true }) });
  assert.equal(await card.locator('[data-system-comment]').count(), 0, '平台提示被标成了运行报错');
  assert.equal(await body.getByRole('button', { name: '查看日志', exact: true }).count(), 0);
});

test(acc.case('D-2082', '任务评论很多、运行块在视野外时，点头部「<名字> 在工作」→ 时间线滚到这次运行的块，块进入视野'), weekly, async () => {
  const space = await createSpace();
  const emp = await createEmployee(space, '按任务描述做。');
  const issue = await createIssue(space, { status: 'backlog', assignee_type: 'employee', assignee_id: emp.id, description: SLEEP });
  try {
    const filler = Array.from({ length: 12 }, (_, n) => `第 ${n + 1} 段：${'很长的一段讨论内容，'.repeat(20)}`).join('\n\n');
    for (let n = 0; n < 15; n += 1) await api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content: `${n}\n\n${filler}` } });
    await openIssue(space, issue);
    await api('PATCH', `/team/v1/issues/${issue.id}`, { body: { status: 'todo' } });
    const chip = page.getByTestId('agent-activity-chip');
    await chip.waitFor({ timeout: 120_000 });
    const run = await until(async () => (await runsOf(issue)).find((r) => ['queued', 'dispatched', 'running'].includes(r.status)), '没有进行中的运行');
    const block = page.locator(`[data-inline-run="${run.id}"]`);
    const inView = async () => {
      const box = await block.boundingBox().catch(() => null);
      const height = page.viewportSize()?.height ?? (await page.evaluate(() => window.innerHeight));
      return Boolean(box && box.y >= 0 && box.y + Math.min(box.height, 40) <= height);
    };
    await page.getByRole('textbox', { name: '标题', exact: true }).scrollIntoViewIfNeeded();
    assert.equal(await inView(), false, '运行块一开始就在视野里，用例没造出要跳的场景');
    await press(chip);
    await until(inView, '点了头部徽标，运行块没有进入视野', 10_000);
  } finally {
    await stopRuns(issue);
  }
});

// Team · 目标的边界（桌面）：D-1895 新建目标一屏放完、没有委托单；D-1896 过了截止日期的目标暂停横幅与「继续」；
// D-1897 判据区确认人工检查；D-1898 收件箱里的暂停通知与行内「继续」；D-1899 在属性里改额度上限；
// D-1901 时间线里「目标已修改」的字段名按中文显示。
// 团队空间、数字员工、目标经控制面对外接口准备，收尾先停运行，再删空间、删数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, TEAM_MODEL, test, USER } from './desktop.mjs';

let page;
const cleanups = [];
const ACTIVE_RUN = ['deferred', 'queued', 'dispatched', 'running', 'waiting', 'waiting_local_directory'];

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
  const token = String(r.node_token);
  const me = await api('GET', '/team/v1/me', { token });
  return { token, userId: String(me.id), name: String(me.display_name || me.username) };
}

/** 团队空间 + 一位「整个团队空间」可调用的数字员工；收尾停掉空间里还在跑的运行，删空间，再删数字员工的 AI 账号。 */
async function spaceWithEmployee(token) {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  const emps = [];
  cleanups.push(async () => {
    for (const run of await api('GET', `/team/v1/spaces/${space.id}/runs?limit=500`, { token })) {
      if (ACTIVE_RUN.includes(run.status)) await api('POST', `/team/v1/runs/${run.id}/cancel`, { token });
    }
    await api('DELETE', `/team/v1/spaces/${space.id}`, { token });
    for (const e of emps) {
      await admin('admin_operator_node_data_cleanup', { name: e.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
      await admin('admin_operator_delete', { name: e.username });
    }
  });
  emps.push(await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  }));
  return { space, emp: emps[0] };
}

function newGoal(token, spaceId, emp, body = {}) {
  return api('POST', `/team/v1/spaces/${spaceId}/goals`, {
    token,
    body: {
      title: accName('goal'),
      description: 'acc：验收用例，什么都不用做。',
      token_budget: 1_000_000,
      checks: [{ kind: 'manual', name: accName('签核') }],
      owner_type: 'employee',
      owner_id: emp.id,
      ...body,
    },
  });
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
const teamNav = () => page.getByRole('complementary', { name: '团队导航', exact: true });

async function until(pred, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(200);
  }
  assert.fail(label);
}

const teamGoal = (token, id) => api('GET', `/team/v1/goals/${id}`, { token });
const dayOffset = (days) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

/** 新目标会唤醒负责人真起一轮运行，这些用例用不上：取消掉。 */
async function quiet(token, spaceId) {
  for (const run of await api('GET', `/team/v1/spaces/${spaceId}/runs?limit=500`, { token })) {
    if (ACTIVE_RUN.includes(run.status)) await api('POST', `/team/v1/runs/${run.id}/cancel`, { token });
  }
}

/** 过了截止日期的推进中目标：等平台（每分钟扫一次）把它暂停。 */
async function overdueGoalPaused(token, spaceId, emp) {
  const goal = await newGoal(token, spaceId, emp, { due_date: dayOffset(-2) });
  await quiet(token, spaceId);
  const deadline = Date.now() + 150_000;
  while (Date.now() < deadline) {
    if ((await teamGoal(token, goal.id)).paused) return goal;
    await page.waitForTimeout(3000);
  }
  assert.fail('2 分半内平台没有把过了截止日期的目标暂停');
}

test(acc.case('D-1895', '新建目标一屏放完：额度预填好、判据直接露出、没有委托单那几栏；建好后是起草判据，详情没有委托单卡片'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const title = accName('goal');

  await go(page, `#/team/${space.id}/goals`);
  await press(page.getByRole('button', { name: '新建目标', exact: true }).first());
  const dialog = page.getByRole('dialog', { name: '新建目标' });
  await dialog.getByLabel('标题', { exact: true }).fill(title);
  await press(dialog.getByRole('button', { name: '负责人', exact: true }));
  await press(page.getByRole('listbox', { name: '负责人' }).getByRole('option', { name: emp.name }));
  const budget = dialog.getByLabel('额度上限（tokens）', { exact: true });
  assert.equal(await budget.inputValue(), '1000000', '额度上限没有预填 1000000');
  await seen(dialog.getByRole('button', { name: '添加检查' }), '判据没有直接露出来');
  await seen(dialog.getByText('不填就由负责人起草，你确认后开工。'), '判据区没写不填会怎样');
  for (const gone of ['其余几栏（可不填）', '合并方式', '限定可连的 SSH 主机', '范围', '约束', '不许改的文件']) {
    assert.equal(await dialog.getByText(gone, { exact: true }).count(), 0, `新建目标还有「${gone}」`);
  }
  const create = dialog.getByRole('button', { name: '创建', exact: true });
  await budget.fill('');
  assert.equal(await create.isDisabled(), true, '额度清空后「创建」不是禁用');
  await budget.fill('1000000');
  await press(create);
  const goalId = (await until(async () => /\/goals\/([^/?]+)$/.exec(await hash()), '建好后没有进入目标详情'))[1];
  await quiet(me.token, space.id);

  await seen(page.getByText('起草判据').first(), '新目标不是「起草判据」');
  assert.equal(await page.getByTestId('goal-contract').count(), 0, '详情还有委托单卡片');
  await seen(page.getByRole('button', { name: '修改额度上限', exact: true }), '属性里没有可改的额度上限');
  const saved = await teamGoal(me.token, goalId);
  assert.equal(saved.owner_id, emp.id);
  assert.equal(saved.token_budget, 1_000_000);
  assert.equal(saved.contract_version, undefined, '接口还带着委托单版本号');
});

test(acc.case('D-1896', '过了截止日期被暂停的目标：详情顶部警示写截止日期，点「继续」前先改到下周，点完警示消失'), { timeout: 300_000 }, async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const goal = await overdueGoalPaused(me.token, space.id, emp);

  await go(page, `#/team/${space.id}/goals/${goal.id}`);
  const banner = page.getByTestId('goal-paused-banner');
  await seen(banner.getByText('过了截止日期，目标已暂停'), '暂停警示没写「过了截止日期，目标已暂停」');
  await seen(banner.getByText(`截止日期 ${dayOffset(-2)} 已过。`), '暂停警示没写截止日期');
  await api('PATCH', `/team/v1/goals/${goal.id}`, { token: me.token, body: { due_date: dayOffset(7) } });
  await press(banner.getByRole('button', { name: '继续', exact: true }));
  await banner.waitFor({ state: 'detached' });
  await until(async () => !(await teamGoal(me.token, goal.id)).paused, '点「继续」后服务端目标还是暂停');
  await quiet(me.token, space.id);
});

test(acc.case('D-1897', '判据区：人工检查「等你确认」，点「确认」后变「通过」、判据进度变 1/1'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const goal = await newGoal(me.token, space.id, emp, { checks: [{ kind: 'manual', name: 'acc-签核' }] });
  await quiet(me.token, space.id);

  await go(page, `#/team/${space.id}/goals/${goal.id}`);
  const section = page.getByRole('region', { name: '判据', exact: true });
  const row = section.locator('li[data-check-id]');
  await seen(row.getByText('acc-签核'), '判据里没有这条人工检查');
  await seen(row.getByText('等你确认'), '人工检查没写「等你确认」');
  await seen(section.getByText('已通过 0 / 1', { exact: true }), '判据进度不是 0/1');
  await press(row.getByRole('button', { name: '确认', exact: true }));
  await until(async () => (await row.getAttribute('data-check-state')) === 'passed', '点「确认」后这一条没有变成通过');
  await seen(row.getByText('通过', { exact: true }), '这一条没写「通过」');
  await seen(row.getByText(/已确认/), '这一条没写谁确认的');
  await seen(section.getByText('已通过 1 / 1', { exact: true }), '判据进度不是 1/1');
  assert.equal((await teamGoal(me.token, goal.id)).verifier.manual_passed, 1);
});

test(acc.case('D-1898', '收件箱里目标暂停的通知：第二行写原因，点开有「继续」，点后目标不再暂停'), { timeout: 300_000 }, async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const goal = await overdueGoalPaused(me.token, space.id, emp);
  await api('PATCH', `/team/v1/goals/${goal.id}`, { token: me.token, body: { due_date: dayOffset(7) } });

  await go(page, `#/team/${space.id}/inbox`);
  const row = page.getByTestId('inbox-row').filter({ hasText: goal.title });
  await seen(row, '收件箱没有这条目标的通知', 30_000);
  await seen(row.getByText('过了截止日期', { exact: true }), '收件箱这一行第二行不是「过了截止日期」');
  await press(row);
  const actions = page.getByTestId('inbox-goal-actions');
  await seen(actions, '点开后没有目标的行内操作');
  await press(actions.getByRole('button', { name: '继续', exact: true }));
  await until(async () => !(await teamGoal(me.token, goal.id)).paused, '点「继续」后服务端目标还是暂停');
  await quiet(me.token, space.id);
});

test(acc.case('D-1899', '在属性里改额度上限：服务端额度变了，时间线写「目标已修改 · 额度上限」'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const goal = await newGoal(me.token, space.id, emp);
  await quiet(me.token, space.id);

  await go(page, `#/team/${space.id}/goals/${goal.id}`);
  await press(page.getByRole('button', { name: '修改额度上限', exact: true }));
  await page.getByLabel('额度上限（tokens）', { exact: true }).fill('2000000');
  await press(page.getByRole('button', { name: '保存', exact: true }));
  await until(async () => (await teamGoal(me.token, goal.id)).token_budget === 2_000_000, '保存后服务端额度没变成 2000000');
  await quiet(me.token, space.id);
  const row = page.locator('[data-update-kind="system"]').filter({ hasText: '目标已修改' }).first();
  await seen(row, '时间线没有「目标已修改」');
  const text = await row.innerText();
  assert.match(text, /目标已修改 · 额度上限/, `时间线这条不是「目标已修改 · 额度上限」: ${text}`);
  assert.doesNotMatch(text, /token_budget/, `时间线露出了字段 key: ${text}`);
});

test(acc.case('D-1901', '加一条检查后时间线写「目标已修改 · 判据」，不露出字段 key'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const goal = await newGoal(me.token, space.id, emp);
  await quiet(me.token, space.id);
  await api('POST', `/team/v1/goals/${goal.id}/checks`, { token: me.token, body: { kind: 'manual', name: accName('签核') } });
  await quiet(me.token, space.id);

  await go(page, `#/team/${space.id}/goals/${goal.id}`);
  const row = page.locator('[data-update-kind="system"]').filter({ hasText: '目标已修改' }).first();
  await seen(row, '时间线没有「目标已修改」');
  const text = await row.innerText();
  assert.match(text, /目标已修改 · 判据/, `时间线这条不是「目标已修改 · 判据」: ${text}`);
  assert.doesNotMatch(text, /checks/, `时间线露出了字段 key: ${text}`);
});

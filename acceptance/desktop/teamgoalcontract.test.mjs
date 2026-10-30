// Team · 目标委托单（桌面）：D-1895 新建目标只填标题和负责人、详情看委托单卡片；D-1896 过了截止日期的目标暂停横幅与「继续」；
// D-1897 完成条件区确认人工检查；D-1898 收件箱里的暂停通知与行内「继续」；D-1899 修改委托单、看版本历史；
// D-1901 时间线和版本历史里委托单改动的字段名按中文显示。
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
      key_results: [{ name: 'acc-完成数', comparator: 'gte', target_value: 1, current_value: 0 }],
      owner_type: 'employee',
      owner_id: emp.id,
      review_interval_seconds: null,
      require_plan_confirm: false,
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

/** 过了截止日期的进行中目标：等平台（每分钟扫一次）把它暂停。 */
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

test(acc.case('D-1895', '新建目标只填标题和负责人：自主程度默认「计划要我确认」、其余几栏收起，建好后详情是规划中、委托单卡片写 v1 和默认边界'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const title = accName('goal');

  await go(page, `#/team/${space.id}/goals`);
  await press(page.getByRole('button', { name: '新建目标', exact: true }).first());
  const dialog = page.getByRole('dialog', { name: '新建目标' });
  await dialog.getByLabel('标题', { exact: true }).fill(title);
  await press(dialog.getByRole('button', { name: '负责人', exact: true }));
  await press(page.getByRole('listbox', { name: '负责人' }).getByRole('option', { name: emp.name }));
  await seen(dialog.getByText('计划要我确认', { exact: true }), '自主程度默认不是「计划要我确认」');
  assert.equal(await dialog.getByTestId('goal-more-fields').count(), 0, '「其余几栏」没有默认收起');
  await press(dialog.getByRole('button', { name: '创建', exact: true }));
  const goalId = (await until(async () => /\/goals\/([^/?]+)$/.exec(await hash()), '建好后没有进入目标详情'))[1];
  await quiet(me.token, space.id);

  await seen(page.getByText('规划中').first(), '新目标不是「规划中」');
  const card = page.getByTestId('goal-contract');
  await seen(card.getByRole('button', { name: '版本历史', exact: true }).getByText('v1'), '委托单卡片没写 v1');
  const merge = card.locator('li').filter({ hasText: '合并要我批准：' }).first();
  await seen(merge, '委托单卡片没有「合并要我批准」');
  assert.match(await merge.innerText(), /合并要我批准：\s*开/, '合并要我批准不是「开」');
  await seen(card.getByText('平台判断的停止条件', { exact: true }), '委托单卡片没有「平台判断的停止条件」');
  await seen(card.getByText('连续失败 3 次', { exact: true }), '停止条件里没写「连续失败 3 次」');
  const saved = await teamGoal(me.token, goalId);
  assert.equal(saved.owner_id, emp.id);
  assert.equal(saved.contract_version, 1);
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

test(acc.case('D-1897', '完成条件区：人工检查「等你确认」，点「确认」后变「通过」、达成数变 1/1'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const goal = await newGoal(me.token, space.id, emp, { key_results: [], checks: [{ kind: 'manual', name: 'acc-签核' }] });
  await quiet(me.token, space.id);

  await go(page, `#/team/${space.id}/goals/${goal.id}`);
  const section = page.getByRole('region', { name: '完成条件', exact: true });
  const row = section.locator('li[data-check-id]');
  await seen(row.getByText('acc-签核'), '完成条件里没有这条人工检查');
  await seen(row.getByText('等你确认'), '人工检查没写「等你确认」');
  await seen(section.getByText('完成条件达成 0/1'), '完成条件达成数不是 0/1');
  await press(row.getByRole('button', { name: '确认', exact: true }));
  await until(async () => (await row.getAttribute('data-check-state')) === 'passed', '点「确认」后这一条没有变成通过');
  await seen(row.getByText('通过', { exact: true }), '这一条没写「通过」');
  await seen(row.getByText(/已确认/), '这一条没写谁确认的');
  await seen(section.getByText('完成条件达成 1/1'), '完成条件达成数不是 1/1');
  assert.equal((await teamGoal(me.token, goal.id)).done_progress.met, 1);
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

test(acc.case('D-1899', '修改委托单的约束：卡片变 v2，展开版本历史有 v2、v1 两条'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const goal = await newGoal(me.token, space.id, emp, { require_plan_confirm: true });
  await quiet(me.token, space.id);
  const text = accName('约束');

  await go(page, `#/team/${space.id}/goals/${goal.id}`);
  const card = page.getByTestId('goal-contract');
  await press(card.getByRole('button', { name: '修改', exact: true }));
  const dialog = page.getByRole('dialog', { name: '修改委托单' });
  await dialog.getByRole('textbox', { name: '约束', exact: true }).fill(text);
  await press(dialog.getByRole('button', { name: '保存', exact: true }));
  await dialog.waitFor({ state: 'detached' });
  const history = card.getByRole('button', { name: '版本历史', exact: true });
  await seen(history.getByText('v2'), '保存后委托单卡片没变成 v2');
  await seen(card.getByText(text), '卡片里没有新的约束');
  await press(history);
  const versions = card.getByRole('list', { name: '版本历史', exact: true }).locator('li');
  await until(async () => (await versions.count()) === 2, '版本历史不是两条');
  assert.match(await versions.nth(0).innerText(), /v2.*约束/s, '最新一条不是「v2 · 约束」');
  assert.match(await versions.nth(1).innerText(), /v1.*创建/s, '最早一条不是「v1 · 创建」');
  const saved = await teamGoal(me.token, goal.id);
  assert.equal(saved.constraints, text);
  assert.equal(saved.contract_version, 2);
});

test(acc.case('D-1901', '加一条检查后委托单变 v2：时间线写「委托单已修改 · v2 · 检查」，版本历史 v2 写「检查」'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const goal = await newGoal(me.token, space.id, emp, { require_plan_confirm: true });
  await quiet(me.token, space.id);
  await api('POST', `/team/v1/goals/${goal.id}/checks`, { token: me.token, body: { kind: 'manual', name: accName('签核') } });
  assert.equal((await teamGoal(me.token, goal.id)).contract_version, 2);

  await go(page, `#/team/${space.id}/goals/${goal.id}`);
  const row = page.locator('[data-update-kind="system"]').filter({ hasText: '委托单已修改' }).first();
  await seen(row, '时间线没有「委托单已修改」');
  const text = await row.innerText();
  assert.match(text, /委托单已修改 · v2 · 检查/, `时间线这条不是「委托单已修改 · v2 · 检查」: ${text}`);
  assert.doesNotMatch(text, /checks/, `时间线露出了字段 key: ${text}`);
  const card = page.getByTestId('goal-contract');
  await press(card.getByRole('button', { name: '版本历史', exact: true }));
  const versions = card.getByRole('list', { name: '版本历史', exact: true }).locator('li');
  await until(async () => (await versions.count()) === 2, '版本历史不是两条');
  const latest = await versions.nth(0).innerText();
  assert.match(latest, /v2.*检查/s, `最新一条不是「v2 · 检查」: ${latest}`);
  assert.doesNotMatch(latest, /checks/, `版本历史露出了字段 key: ${latest}`);
});

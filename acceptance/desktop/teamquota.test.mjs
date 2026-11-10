// Team · 追加 · 额度（第 25 项，桌面）：D-410 数字员工详情的额度一行；D-411 用量页排行里的额度；
// D-412 额度用完的任务失败卡与收件箱；D-413 额度用完的对话失败卡；D-414 用到 80% 黄色提示与收件箱提醒。
// 团队空间、数字员工、任务、对话经控制面对外接口准备；压额度只压用例临时建的数字员工（管理端设它自己的 5 小时额度），
// 不碰 marcus 和全局默认值。D-412 ~ D-414 要数字员工先真跑完一个任务记下用量（周档）。收尾删空间和 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, TEAM_MODEL, test, USER, WEEKLY } from './desktop.mjs';

let page;
let me;
const cleanups = [];
const weekly = { skip: !WEEKLY && '每周档' };
const EXHAUSTED_TEXT = /Beatrice 5 小时额度已用完，(.+ 恢复|稍后恢复)/;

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

async function until(pred, label, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.fail(label);
}

before(async () => {
  ({ page } = await app());
  me = await login(USER, PASSWORD);
});
after(async () => {
  const errors = [];
  for (const fn of cleanups.reverse()) {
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

/** 只改这个数字员工自己的 5 小时额度；null = 跟随全局默认 */
const setLimit = (emp, limit) => admin('admin_operator_node_quota_set', { user_id: emp.id, token_quota_5h: limit });
const ENDED = ['completed', 'failed', 'cancelled'];
const runsOf = (issue) => api('GET', `/team/v1/issues/${issue.id}/runs`);
const assign = (space, emp, title) =>
  api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title, assignee_type: 'employee', assignee_id: emp.id } });

async function stopAll(issue) {
  for (const r of await runsOf(issue)) if (!ENDED.includes(r.status)) await api('POST', `/team/v1/runs/${r.id}/cancel`);
}

/** acc- 团队空间 + 数字员工；收尾放回它的额度、删空间和 AI 账号。 */
async function spaceWithEmployee() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', instructions: '只回复 OK，不做别的。' },
  });
  cleanups.push(async () => {
    await setLimit(emp, null).catch(() => {});
    await api('DELETE', `/team/v1/spaces/${space.id}`);
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  return { space, emp };
}

/** 数字员工真跑完一个任务（记下用量）；返回空间、员工和它用掉的 tokens。 */
async function employeeWithUsage() {
  const { space, emp } = await spaceWithEmployee();
  const issue = await assign(space, emp, accName('issue'));
  const run = await until(async () => {
    const [latest] = await runsOf(issue);
    return latest && ENDED.includes(latest.status) && latest;
  }, '数字员工的运行一直没结束', 300_000);
  assert.equal(run.status, 'completed', `运行没成功：${run.failure_reason} ${run.error ?? ''}`.slice(0, 300));
  const t = (await api('GET', `/team/v1/employees/${emp.id}/usage`)).totals;
  const used = t.input_tokens + t.output_tokens + t.cache_read_tokens + t.cache_creation_tokens;
  assert.ok(used > 0, '真跑完的运行没有记下用量');
  return { space, emp, used };
}

/** 额度压到 1 再派一个任务 → 以 quota.window_exhausted 失败；同一文件里的两条用例共用这一个员工 */
let exhausted;
function exhaustedEmployee() {
  exhausted ??= (async () => {
    const { space, emp } = await employeeWithUsage();
    await setLimit(emp, 1);
    const issue = await assign(space, emp, accName('quota-out'));
    const run = await until(async () => {
      const [latest] = await runsOf(issue);
      return latest && ENDED.includes(latest.status) && latest;
    }, '额度用完后派的任务一直没结束', 120_000);
    await stopAll(issue);
    assert.equal(run.failure_reason, 'quota.window_exhausted', `失败原因不对：${run.failure_reason}`);
    return { space, emp, issue };
  })();
  return exhausted;
}

const quotaLine = () => page.getByTestId('employee-quota');

test(acc.case('D-410', '数字员工详情：用量卡顶上一行是「Beatrice 5 小时额度」，设了额度写「剩余 x / 上限 · 已用 x%」，不限额写「不限」'), async () => {
  const { space, emp } = await spaceWithEmployee();
  await setLimit(emp, 1_000_000);
  await go(page, `#/team/${space.id}/employees/${emp.id}`);
  await seen(quotaLine().getByText('Beatrice 5 小时额度', { exact: true }), '详情页用量卡没有额度这一行');
  await until(async () => /^剩余 1\.0M \/ 1\.0M · 已用 0%/.test((await quotaLine().locator('[data-quota-state]').innerText()).trim()),
    '设了额度后没写「剩余 1.0M / 1.0M · 已用 0%」');
  assert.equal(await quotaLine().locator('[data-quota-state]').getAttribute('data-quota-state'), 'ok');
  await setLimit(emp, 0);
  await go(page, `#/team/${space.id}/employees`);
  await go(page, `#/team/${space.id}/employees/${emp.id}`);
  await until(async () => (await quotaLine().locator('[data-quota-state]').innerText()).trim() === '不限', '不限额时没写「不限」');
});

test(acc.case('D-411', '用量页「按数字员工」：员工名下面一行写它的 5 小时额度，表头不变'), async () => {
  const { space, emp } = await spaceWithEmployee();
  const issue = await assign(space, emp, accName('issue'));
  await until(async () => {
    await stopAll(issue);
    const runs = await runsOf(issue);
    return runs.length > 0 && runs.every((r) => ENDED.includes(r.status));
  }, '运行没能停下来');
  await setLimit(emp, 1_000_000);
  await go(page, `#/team/${space.id}/usage`);
  const row = page.getByRole('region', { name: '按数字员工' }).getByRole('row').filter({ hasText: emp.name });
  await row.waitFor();
  const line = row.getByTestId('leaderboard-quota');
  await until(async () => /^5 小时额度 已用 \d+%/.test((await line.innerText()).trim()), '排行里这个员工名下没有额度一行');
});

test(acc.case('D-412', '额度用完：任务失败卡写「Beatrice 5 小时额度已用完，几点恢复」、没有换模型 / 复制给管理员；收件箱有一条额度用完'), weekly, async () => {
  const { space, emp, issue } = await exhaustedEmployee();
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  const card = page.locator(`[data-failed-run]`);
  await card.waitFor({ timeout: 30_000 });
  const text = await card.innerText();
  assert.match(text, EXHAUSTED_TEXT, `失败卡没写额度用完、几点恢复：${text.slice(0, 200)}`);
  assert.doesNotMatch(text, /模型额度不足|充值|换模型/, '额度用完不该建议换模型或充值');
  assert.equal(await card.getByRole('button', { name: '换模型分组', exact: true }).count(), 0, '不该有「换模型分组」');
  assert.equal(await card.getByRole('button', { name: '复制给管理员', exact: true }).count(), 0, '不该有「复制给管理员」');

  await go(page, `#/team/${space.id}/inbox`);
  const row = page.getByTestId('inbox-row').filter({ hasText: `${emp.name} 的 Beatrice 5 小时额度已用完` });
  await until(async () => (await row.count()) === 1, '收件箱没有这条额度用完的通知', 60_000);
  assert.match(await row.innerText(), EXHAUSTED_TEXT, '收件箱这一行没写几点恢复');
});

test(acc.case('D-413', '额度用完：对话里失败的一轮写额度用完、几点恢复，没有「换模型分组」'), weekly, async () => {
  const { space, emp } = await exhaustedEmployee();
  const chat = await api('POST', `/team/v1/spaces/${space.id}/chats`, { body: { employee_id: emp.id, title: accName('chat') } });
  await api('POST', `/team/v1/chats/${chat.id}/messages`, { body: { locale: 'zh-CN', content: 'acc-额度用完了吗' } });
  await until(
    async () => (await api('GET', `/team/v1/chats/${chat.id}/messages?limit=50`)).messages.find((m) => m.failure_reason === 'quota.window_exhausted'),
    '这一轮没有以额度用完失败',
    120_000,
  );
  await go(page, `#/team/${space.id}/chat?session=${chat.id}`);
  const card = page.locator('[data-role="assistant"] [role="alert"]');
  await card.waitFor({ timeout: 30_000 });
  const text = await card.innerText();
  assert.match(text, EXHAUSTED_TEXT, `对话失败卡没写额度用完、几点恢复：${text.slice(0, 200)}`);
  assert.equal(await card.getByRole('button', { name: '换模型分组', exact: true }).count(), 0, '不该有「换模型分组」');
  assert.equal(await card.getByRole('button', { name: '复制给管理员', exact: true }).count(), 0, '不该有「复制给管理员」');
});

test(acc.case('D-414', '用到 80%：详情页额度一行变黄、写已用多少和几点恢复；收件箱有一条「已用 x%」的提醒'), weekly, async () => {
  const { space, emp, used } = await employeeWithUsage();
  await setLimit(emp, Math.floor(used / 0.85) + 1); // 约 85%
  const issue = await assign(space, emp, accName('quota-warn'));
  await until(async () => {
    await stopAll(issue);
    const runs = await runsOf(issue);
    return runs.length > 0 && runs.every((r) => ENDED.includes(r.status));
  }, '运行没能停下来');

  await go(page, `#/team/${space.id}/employees/${emp.id}`);
  const value = quotaLine().locator('[data-quota-state]');
  await until(async () => (await value.getAttribute('data-quota-state')) === 'warning', '用到 85% 额度一行不是提醒态');
  assert.match((await value.innerText()).trim(), /^剩余 \S+ \/ \S+ · 已用 (8\d|9\d)%/, '没写剩余 / 上限和已用多少');
  const color = await value.evaluate((el) => getComputedStyle(el).color);
  const muted = await quotaLine().getByText('Beatrice 5 小时额度', { exact: true }).evaluate((el) => getComputedStyle(el).color);
  assert.notEqual(color, muted, '提醒态没有换颜色');

  await go(page, `#/team/${space.id}/inbox`);
  const row = page.getByTestId('inbox-row').filter({ hasText: `${emp.name} 的 Beatrice 5 小时额度已用` });
  await until(async () => (await row.count()) === 1, '收件箱没有用到 80% 的提醒', 60_000);
  assert.match(await row.innerText(), /Beatrice 5 小时额度已用 \d+%/, '收件箱这一行没写已用多少');
});

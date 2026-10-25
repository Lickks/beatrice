// Team · 用量（桌面）：D-237 用量页的数字卡、趋势、排行、筛选与错误页签；D-368 排行表的列、排序与趋势浮层。
// 团队空间、数字员工、项目、任务经控制面对外接口准备，派活后马上停掉运行（一次已结束的运行）；收尾删空间和 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, test, USER } from './desktop.mjs';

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

/** acc- 团队空间 + 数字员工 + 项目里的任务，派活后马上停掉（一次已结束的运行）；收尾删空间和 AI 账号。 */
async function spaceWithEndedRun() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', access: 'space', instructions: '只回复 OK，不做别的。' },
  });
  cleanups.push(async () => {
    await api('DELETE', `/team/v1/spaces/${space.id}`);
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    body: { title: accName('issue'), project_id: project.id, assignee_type: 'employee', assignee_id: emp.id },
  });
  await until(async () => {
    const runs = await api('GET', `/team/v1/issues/${issue.id}/runs`);
    for (const r of runs) {
      if (!['completed', 'failed', 'cancelled'].includes(r.status)) await api('POST', `/team/v1/runs/${r.id}/cancel`);
    }
    return runs.length > 0 && runs.every((r) => ['completed', 'failed', 'cancelled'].includes(r.status));
  }, '运行没能停下来');

  return { space, emp, project };
}

test(acc.case('D-237', '用量页：数字卡、趋势、按数字员工排行；时间范围与项目筛选；错误页签'), async () => {
  const { space, emp, project } = await spaceWithEndedRun();
  await go(page, `#/team/${space.id}/usage`);
  for (const label of ['费用 · 30 天', 'Tokens · 30 天', '运行时长 · 30 天', '运行 · 30 天']) {
    await page.getByText(label, { exact: true }).waitFor();
  }
  await page.getByRole('img', { name: '趋势' }).waitFor();
  const board = page.getByRole('region', { name: '按数字员工' });
  const row = board.getByRole('row').filter({ hasText: emp.name });
  await row.waitFor();

  await press(page.getByRole('radio', { name: '7 天', exact: true }));
  await page.getByText('运行 · 7 天', { exact: true }).waitFor();
  await press(page.getByRole('combobox', { name: '项目', exact: true }));
  await press(page.getByRole('option', { name: project.title, exact: true }));
  await row.waitFor();

  await press(page.getByRole('tab', { name: '错误', exact: true }));
  for (const label of ['失败率', '按原因', '按数字员工']) {
    await seen(page.getByText(label, { exact: true }).first(), `错误页签缺少「${label}」`);
  }
});

test(acc.case('D-368', '用量页「按数字员工」：运行 / 失败分列、默认按 Tokens 降序、表头点了换排序，数字列不出卡片；趋势柱悬停即出浮层'), async () => {
  const { space, emp } = await spaceWithEndedRun();
  await go(page, `#/team/${space.id}/usage`);
  const board = page.getByRole('region', { name: '按数字员工' });
  const row = board.getByRole('row').filter({ hasText: emp.name });
  await row.waitFor();
  const headers = (await board.getByRole('columnheader').allInnerTexts()).map((h) => h.trim());
  assert.deepEqual(headers, ['数字员工', '费用', 'Tokens', '运行时长', '运行', '失败'], `表头不对：${headers.join(' / ')}`);
  const sortOf = (label) => board.getByRole('columnheader', { name: label, exact: true }).getAttribute('aria-sort');
  assert.equal(await sortOf('Tokens'), 'descending', '默认不是按 Tokens 降序');
  await press(board.getByRole('button', { name: '费用', exact: true }));
  assert.equal(await sortOf('费用'), 'descending', '点「费用」后不是按费用降序');
  await press(board.getByRole('button', { name: '费用', exact: true }));
  assert.equal(await sortOf('费用'), 'ascending', '再点「费用」没有换成升序');
  const card = await board.boundingBox();
  const last = await board.getByRole('columnheader', { name: '失败', exact: true }).boundingBox();
  assert.ok(last && card && last.x + last.width <= card.x + card.width + 1, '「失败」列超出了卡片右边');

  await page.getByTestId('usage-bar').last().hover();
  const tip = page.getByTestId('usage-bar-tooltip');
  await tip.waitFor({ timeout: 1_000 });
  const d = new Date();
  const todayKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  await seen(tip.getByText(todayKey, { exact: true }), '悬停最后一根柱子，浮层里没有今天的日期');
});

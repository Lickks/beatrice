// Team · 用量（桌面）：D-237 用量页的数字卡、趋势、排行、筛选与错误页签；D-368 排行表的列、排序与趋势浮层；
// D-377 项目筛选（长名字、清除、空项目）与排行点进员工；D-378 错误页签点原因列出失败运行、直达任务；
// D-387 点数字员工列出全部能看的失败运行、没列出的按缘由计数；D-388 页签名、趋势默认指标与全 0 说明；
// D-755 错误页签的失败构成条和「按数字员工」切按失败率排。
// 团队空间、数字员工、项目、任务经控制面对外接口准备，派活后马上停掉运行（一次已结束的运行）；收尾删空间和 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, TEAM_MODEL, test, USER, WEEKLY } from './desktop.mjs';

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
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', instructions: '只回复 OK，不做别的。' },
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

test(acc.case('D-377', '用量页项目筛选：长名字一行、能一键清除、空项目说明白；排行点进数字员工'), async () => {
  const { space, emp } = await spaceWithEndedRun();
  const long = await api('POST', `/team/v1/spaces/${space.id}/projects`, {
    body: { title: `${accName('proj')}-超长项目名用来检查用量页项目筛选下拉怎么截断 A very long project title for truncation checks` },
  });
  await go(page, `#/team/${space.id}/usage`);
  const board = page.getByRole('region', { name: '按数字员工' });
  await board.getByRole('row').filter({ hasText: emp.name }).waitFor();

  await press(page.getByRole('combobox', { name: '项目', exact: true }));
  const option = page.getByRole('option', { name: long.title, exact: true });
  await option.waitFor();
  const box = await option.boundingBox();
  assert.ok(box && box.height <= 40, `超长项目名的选项折行了：高 ${box?.height}px`);
  assert.equal(await option.getAttribute('title'), long.title, '选项悬停看不到全名');
  const panel = await page.getByRole('listbox').boundingBox();
  assert.ok(panel && panel.width >= 239, `下拉浮层太窄：${panel?.width}px`);
  await press(option);
  await seen(page.getByText('这个项目在所选时间内没有运行', { exact: true }), '空项目没有说明是这个项目没有运行');

  await press(page.getByRole('button', { name: '清除项目筛选，看全部项目', exact: true }));
  await seen(page.getByRole('combobox', { name: '项目', exact: true }).getByText('全部项目', { exact: true }), '清除后没回到「全部项目」');
  const row = board.getByRole('row').filter({ hasText: emp.name });
  await row.waitFor();
  await press(row);
  await until(async () => (await page.evaluate(() => location.hash)).includes(`/employees/${encodeURIComponent(emp.id)}`), '点排行的行没有进数字员工详情');
});

test(acc.case('D-378', '用量页错误页签：点原因列出失败的运行，能看执行记录、能进任务'), { skip: !WEEKLY && '每周档' }, async () => {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', instructions: '只回复 OK，不做别的。' },
  });
  cleanups.push(async () => {
    await api('DELETE', `/team/v1/spaces/${space.id}`);
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await api('POST', `/team/v1/projects/${project.id}/resources`, {
    body: { kind: 'awb', ref: { source: 'git', git_url: 'https://acc-unreachable.invalid/acc/broken.git' } },
  });
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    body: { title: accName('issue'), project_id: project.id, assignee_type: 'employee', assignee_id: emp.id },
  });
  await until(async () => {
    const runs = await api('GET', `/team/v1/issues/${issue.id}/runs`);
    return runs.some((r) => r.status === 'failed' && r.failure_reason === 'environment_prepare_failed');
  }, '仓库拉不下来，运行却一直没有以「工位准备失败」结束', 300_000);

  await go(page, `#/team/${space.id}/usage?tab=errors`);
  const reasons = page.getByRole('region', { name: '按原因', exact: true });
  await press(reasons.getByRole('row').filter({ hasText: '工位准备失败' }));
  const runs = page.getByRole('region', { name: '失败的运行 · 工位准备失败', exact: true });
  await seen(runs.getByText(issue.identifier, { exact: true }), '失败的运行里没有这个任务的编号');
  await seen(runs.getByText(issue.title, { exact: true }), '失败的运行里没有这个任务的标题');
  await press(runs.getByRole('button', { name: '执行记录', exact: true }).first());
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  await press(runs.getByRole('button', { name: new RegExp(issue.title) }));
  await until(async () => (await page.evaluate(() => location.hash)).includes(`/issues/${issue.id}`), '点失败的运行没有进任务详情');
});

test(acc.case('D-387', '用量页错误页签：点数字员工列出全部能看的失败运行（含对话里的），删掉的对话按缘由计数、失败数旁写可查看几次'), { skip: !WEEKLY && '每周档' }, async () => {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', instructions: '只回复 OK，不做别的。' },
  });
  cleanups.push(async () => {
    await api('DELETE', `/team/v1/spaces/${space.id}`);
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  // 项目挂一个拉不下来的仓库：任务和挂这个项目的对话，运行都会以「工位准备失败」结束
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await api('POST', `/team/v1/projects/${project.id}/resources`, {
    body: { kind: 'awb', ref: { source: 'git', git_url: 'https://acc-unreachable.invalid/acc/broken.git' } },
  });
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    body: { title: accName('issue'), project_id: project.id, assignee_type: 'employee', assignee_id: emp.id },
  });
  const chat = async (title) => {
    const c = await api('POST', `/team/v1/spaces/${space.id}/chats`, { body: { employee_id: emp.id, title, project_id: project.id } });
    const sent = await api('POST', `/team/v1/chats/${c.id}/messages`, { body: { locale: 'zh-CN', content: '只回复 OK。' } });
    return { chat: c, runId: sent.run_id };
  };
  const kept = await chat(accName('chat'));
  const doomed = await chat(accName('chat'));
  const failed = async (id) => (await api('GET', `/team/v1/runs/${id}`)).status === 'failed';
  await until(async () => {
    const runs = await api('GET', `/team/v1/issues/${issue.id}/runs`);
    return runs.some((r) => r.status === 'failed') && (await failed(kept.runId)) && (await failed(doomed.runId));
  }, '仓库拉不下来，任务和对话的运行却没有都以失败结束', 300_000);
  await api('DELETE', `/team/v1/chats/${doomed.chat.id}`);

  await go(page, `#/team/${space.id}/usage?tab=errors`);
  const byEmployee = page.getByRole('region', { name: '按数字员工', exact: true });
  const row = byEmployee.getByRole('row').filter({ hasText: emp.name });
  await seen(row.getByTitle('可查看 2 / 共 3', { exact: true }), '失败数旁没有写「可查看 2 / 共 3」');
  await press(row);
  const runs = page.getByRole('region', { name: `失败的运行 · ${emp.name}`, exact: true });
  await seen(runs.getByText(issue.title, { exact: true }), '失败的运行里没有任务上的那次');
  await seen(runs.getByText(`对话：${kept.chat.title}`, { exact: true }), '失败的运行里没有对话里的那次');
  await seen(runs.getByText('另有 1 次在已删除的对话里，没有列出。', { exact: true }), '没写清删掉的对话里那次为什么没列出');
  const inView = await runs.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.top < window.innerHeight && r.bottom > 0;
  });
  assert.ok(inView, '点开后失败的运行卡片不在可见区域');
  const chatRow = runs.getByRole('listitem').filter({ hasText: `对话：${kept.chat.title}` });
  await press(chatRow.getByRole('button', { name: '执行记录', exact: true }));
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
});

test(acc.case('D-388', '用量页：页签叫「概览 / 错误」；没有 Tokens 时趋势默认看第一个有数据的指标，运行按结果分色，切到 Tokens 图里写明没有记录'), async () => {
  const { space } = await spaceWithEndedRun();
  await go(page, `#/team/${space.id}/usage`);
  await page.getByRole('tab', { name: '概览', exact: true }).waitFor();
  await page.getByRole('tab', { name: '错误', exact: true }).waitFor();
  const metric = (label) => page.getByRole('radio', { name: label, exact: true });
  // 停掉的运行没有 Tokens、费用；跑没跑起来决定有没有时长。默认指标是 Tokens → 费用 → 时长 → 运行里第一个不为 0 的
  const { daily } = await api('GET', `/team/v1/spaces/${space.id}/usage/overview?days=30`);
  const sum = (f) => daily.reduce((n, d) => n + f(d), 0);
  const tokens = sum((d) => d.input_tokens + d.output_tokens + d.cache_read_tokens + d.cache_creation_tokens);
  assert.equal(tokens, 0, '停掉的运行竟然有 Tokens，造不出「Tokens 全为 0」');
  const expected = sum((d) => d.cost_usd) > 0 ? '费用' : sum((d) => d.total_seconds) > 0 ? '时长' : '运行';
  await until(async () => (await metric(expected).getAttribute('aria-checked')) === 'true', `Tokens 全是 0 时趋势没有默认看「${expected}」`);
  await press(metric('运行'));
  await seen(page.getByTestId('usage-bar-part').first(), '「运行」趋势没有按结果分段');
  await seen(page.getByText('已停止', { exact: true }).first(), '「运行」趋势没有「已停止」图例');
  await press(metric('Tokens'));
  await seen(page.getByText('所选时间内没有 Tokens 记录', { exact: true }), 'Tokens 全是 0 时图里没有说明');
});

test(acc.case('D-755', '用量页错误页签：「按原因」顶上有失败构成条（工位准备失败归「运行时」），「按数字员工」能切按失败率排、样本不足的失败率灰显'), { skip: !WEEKLY && '每周档' }, async () => {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', instructions: '只回复 OK，不做别的。' },
  });
  cleanups.push(async () => {
    await api('DELETE', `/team/v1/spaces/${space.id}`);
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await api('POST', `/team/v1/projects/${project.id}/resources`, {
    body: { kind: 'awb', ref: { source: 'git', git_url: 'https://acc-unreachable.invalid/acc/broken.git' } },
  });
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    body: { title: accName('issue'), project_id: project.id, assignee_type: 'employee', assignee_id: emp.id },
  });
  await until(async () => {
    const runs = await api('GET', `/team/v1/issues/${issue.id}/runs`);
    return runs.some((r) => r.status === 'failed' && r.failure_reason === 'environment_prepare_failed');
  }, '仓库拉不下来，运行却一直没有以「工位准备失败」结束', 300_000);

  await go(page, `#/team/${space.id}/usage?tab=errors`);
  const mix = page.getByRole('region', { name: '按原因', exact: true }).getByRole('list', { name: '失败构成', exact: true });
  await mix.waitFor();
  const items = (await mix.getByRole('listitem').allInnerTexts()).map((x) => x.replace(/\s+/g, ''));
  assert.ok(items.length === 1 && /^运行时\d+$/.test(items[0]), `失败构成不对：${items.join(' / ')}`);
  const card = page.getByRole('region', { name: '按数字员工', exact: true });
  await press(card.getByRole('radio', { name: '失败率', exact: true }));
  assert.equal(await card.getByRole('radio', { name: '失败率', exact: true }).getAttribute('aria-checked'), 'true', '没切到按失败率排');
  const row = card.getByRole('row').filter({ hasText: emp.name });
  const rate = row.getByRole('cell').last();
  assert.match(await rate.innerText(), /^\d+%$/, '「按数字员工」这一行没有失败率');
  assert.equal(await rate.getAttribute('title'), '运行不足 10 次，失败率仅供参考', '样本不足时失败率没有提示');
});

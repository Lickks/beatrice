// Team · 目标的五段与 AI 评估（桌面，ADR-0036）：D-1895 新建目标的五段输入和必填校验；D-1896 过了截止日期的目标暂停横幅与「继续」；
// D-1897 页头「编辑」「暂停」「取消目标」，没有「标记达成」，手动暂停与继续；D-2270 列表里暂停的目标单独一组「等你处理」；D-1898 收件箱里的暂停通知与行内「继续」；
// D-1899 在属性里改额度上限；D-1901 时间线里「目标已修改」的字段名按中文显示；
// D-2269（周档）员工提问暂停：横幅只有一个回复框，「进展」里每一轮一行。
// D-2252（周档）独立评估判达成后，详情「达成条件」逐条列出结论、点开看证据，目标列表写满足条数。
// 团队空间、数字员工、目标经控制面对外接口准备，收尾先停运行，再删空间、删数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, TEAM_MODEL, test, USER, WEEKLY } from './desktop.mjs';

let page;
const cleanups = [];
const ACTIVE_RUN = ['deferred', 'queued', 'dispatched', 'running', 'waiting', 'waiting_local_directory'];
/** 负责人什么都不做：这些用例只看界面，不要它交审计、停下或建任务 */
const HOLD = 'acc：验收用例的目标。每一轮什么都不做：不建任务、不改文件，不调 goal_submit / goal_stop / goal_question_ask / goal_escalate，直接结束运行。';
/** 负责人自己做不到的达成条件：只有人留言才算 */
const DONE_WHEN = '提出人在这个目标下留言 `acc-done`。';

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
      description: HOLD,
      done_when: DONE_WHEN,
      token_budget: 1_000_000,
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

test(acc.case('D-1895', '新建目标按轻重排：大标题不带示例、「怎样算达成」只有一个输入框（说明和例子在灰字里，判不了的反例在 ⓘ 提示里）、边界默认折叠，额度在底部属性行默认留空（不限）、没有判据；最终目标、达成条件、负责人缺一样或额度填 0「创建」就不能点；建好直接推进中'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const title = accName('goal');

  await go(page, `#/team/${space.id}/goals`);
  await press(page.getByRole('button', { name: '新建目标', exact: true }).first());
  const dialog = page.getByRole('dialog', { name: '新建目标' });
  for (const label of ['标题', '描述', '达成条件']) {
    await seen(dialog.getByLabel(label, { exact: true }), `新建目标没有「${label}」输入框`);
  }
  assert.equal(await dialog.getByLabel('标题', { exact: true }).getAttribute('placeholder'), '要达成什么', '标题的灰字不是「要达成什么」');
  const desc = dialog.getByLabel('描述', { exact: true });
  const line = await desc.evaluate((el) => parseFloat(getComputedStyle(el).lineHeight));
  assert.ok((await desc.boundingBox()).height < line * 1.6, '描述空着时不止一行高');
  // 达成条件：只有标题和一个输入框，不套卡片；说明和例子在灰字里
  const done = dialog.getByRole('region', { name: '怎样算达成', exact: true });
  assert.equal(await done.evaluate((el) => getComputedStyle(el).borderTopWidth), '0px', '「怎样算达成」外面还套着卡片');
  const hint = await dialog.getByLabel('达成条件', { exact: true }).getAttribute('placeholder');
  for (const text of ['一行一条，每条写清怎么验证', '压测全部对外接口，p95 响应时间低于 3 秒', '所有对外接口都先读缓存，没命中才查库']) {
    assert.ok(hint.includes(text), `达成条件的灰字里没有「${text}」: ${hint}`);
  }
  for (const gone of [/^一行一条。可以是定性的/, '✗ 判不了', /^建好就开工/]) {
    assert.equal(await dialog.getByText(gone).count(), 0, `弹窗里还常显「${gone}」`);
  }
  await page.getByRole('button', { name: '怎么写达成条件', exact: true }).hover();
  const tip = page.getByRole('tooltip');
  await seen(tip.getByText(/每条都要能验证/), 'ⓘ 提示里没写「每条都要能验证」');
  await seen(tip.getByText(/✗ 判不了：接口性能明显变好/), 'ⓘ 提示里没有「✗ 判不了」反例');
  await dialog.getByLabel('标题', { exact: true }).hover();
  // 改动范围、约束、停止条件收在「边界（可选）」里，默认折叠
  const bounds = dialog.getByRole('button', { name: /^边界（可选）/ });
  assert.equal(await bounds.getAttribute('aria-expanded'), 'false', '「边界」默认不是折叠的');
  assert.equal(await dialog.getByLabel('约束', { exact: true }).count(), 0, '边界折叠时就露出了「约束」');
  await press(bounds);
  for (const label of ['改动范围', '约束', '停止条件']) {
    await seen(dialog.getByLabel(label, { exact: true }), `点开边界后没有「${label}」输入框`);
  }
  for (const gone of ['添加检查', '判据', '其余几栏（可不填）', '合并方式', '限定可连的 SSH 主机', '不许改的文件']) {
    assert.equal(await dialog.getByText(gone, { exact: true }).count(), 0, `新建目标还有「${gone}」`);
  }
  const budget = dialog.getByLabel('额度上限（tokens）', { exact: true });
  assert.deepEqual([await budget.inputValue(), await budget.getAttribute('placeholder')], ['', '不限'], '额度上限不是默认留空、灰字「不限」');
  const create = dialog.getByRole('button', { name: '创建', exact: true });
  const doneWhen = dialog.getByLabel('达成条件', { exact: true });

  await dialog.getByLabel('标题', { exact: true }).fill(title);
  await doneWhen.fill(DONE_WHEN);
  assert.equal(await create.isDisabled(), true, '没选负责人时「创建」不是禁用');
  await press(dialog.getByRole('button', { name: '负责人', exact: true }));
  await press(page.getByRole('listbox', { name: '负责人' }).getByRole('option', { name: emp.name }));
  assert.equal(await create.isDisabled(), false, '最终目标、达成条件、负责人都齐了（额度不限）「创建」还是禁用');
  await doneWhen.fill('   ');
  assert.equal(await create.isDisabled(), true, '达成条件只有空白时「创建」不是禁用');
  await doneWhen.fill(DONE_WHEN);
  await dialog.getByLabel('标题', { exact: true }).fill('');
  assert.equal(await create.isDisabled(), true, '没写最终目标时「创建」不是禁用');
  await dialog.getByLabel('标题', { exact: true }).fill(title);
  await budget.fill('0');
  assert.equal(await create.isDisabled(), true, '额度填 0 时「创建」不是禁用');
  await budget.fill('1000000');
  assert.equal(await create.isDisabled(), false, '额度填 1000000 后「创建」还是禁用');
  await dialog.getByLabel('描述', { exact: true }).fill(HOLD);
  await dialog.getByLabel('停止条件', { exact: true }).fill('acc 要改数据库结构');
  await press(create);
  const goalId = (await until(async () => /\/goals\/([^/?]+)$/.exec(await hash()), '建好后没有进入目标详情'))[1];
  await quiet(me.token, space.id);

  await seen(page.getByText('推进中').first(), '新目标不是「推进中」');
  assert.equal(await page.getByRole('button', { name: '确认判据', exact: true }).count(), 0, '详情还有「确认判据」');
  const budgetProp = page.getByRole('button', { name: '修改额度上限', exact: true });
  await seen(budgetProp, '属性里没有可改的额度上限');
  await seen(budgetProp.getByRole('progressbar'), '额度上限下面没有额度进度条');
  const saved = await teamGoal(me.token, goalId);
  assert.deepEqual([saved.status, saved.owner_id, saved.token_budget, saved.done_when, saved.stop_if, saved.scope],
    ['running', emp.id, 1_000_000, DONE_WHEN, 'acc 要改数据库结构', '']);
  assert.equal(saved.checks, undefined, '接口还带着判据');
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

test(acc.case('D-1897', '推进中的目标页头有「编辑」「暂停」「取消目标」、没有「标记达成」「确认判据」「重开」；点「暂停」→ 服务端手动暂停、横幅写「目标已手动暂停」有「继续」；点「继续」→ 不再暂停、「暂停」回来'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const goal = await newGoal(me.token, space.id, emp);
  await quiet(me.token, space.id);

  await go(page, `#/team/${space.id}/goals/${goal.id}`);
  const pause = page.getByRole('button', { name: '暂停', exact: true });
  await seen(pause, '推进中的目标页头没有「暂停」');
  await seen(page.getByRole('button', { name: '取消目标', exact: true }), '推进中的目标没有「取消目标」');
  await seen(page.getByRole('button', { name: '编辑', exact: true }), '推进中的目标页头没有「编辑」');
  for (const gone of ['标记达成', '确认判据', '重开']) {
    assert.equal(await page.getByRole('button', { name: gone, exact: true }).count(), 0, `页头还有「${gone}」`);
  }

  await press(pause);
  await until(async () => (await teamGoal(me.token, goal.id)).pause_reason === 'manual', '点「暂停」后服务端没有手动暂停');
  const banner = page.getByTestId('goal-paused-banner');
  await seen(banner.getByText('目标已手动暂停', { exact: false }), '横幅没写「目标已手动暂停」');
  await pause.waitFor({ state: 'detached' });
  await press(banner.getByRole('button', { name: '继续', exact: true }));
  await banner.waitFor({ state: 'detached' });
  await until(async () => !(await teamGoal(me.token, goal.id)).paused, '点「继续」后服务端目标还是暂停');
  await seen(pause, '继续之后页头的「暂停」没回来');
  await quiet(me.token, space.id);
});

test(acc.case('D-2270', '目标列表：暂停的目标单独在最上面一组「等你处理」，「推进中」组里只有没暂停的；继续之后它回到「推进中」、「等你处理」组消失'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const held = await newGoal(me.token, space.id, emp, { title: accName('goal-held') });
  const going = await newGoal(me.token, space.id, emp, { title: accName('goal-going') });
  await quiet(me.token, space.id);
  await api('POST', `/team/v1/goals/${held.id}/pause`, { token: me.token });

  await go(page, `#/team/${space.id}/goals`);
  const waiting = page.getByRole('region', { name: '等你处理', exact: true });
  const running = page.getByRole('region', { name: '推进中', exact: true });
  await seen(waiting.getByText(held.title), '暂停的目标不在「等你处理」组');
  await seen(waiting.getByTestId('goal-paused-tag'), '「等你处理」组里的目标没有「已暂停」标');
  await seen(running.getByText(going.title), '没暂停的目标不在「推进中」组');
  assert.equal(await running.getByText(held.title).count(), 0, '暂停的目标还在「推进中」组');
  const sections = await page.getByRole('region').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
  assert.equal(sections.filter((n) => n === '等你处理' || n === '推进中')[0], '等你处理', `「等你处理」不在最上面: ${sections}`);

  // 列表跟着 goal: 实时事件刷新，不用重开页面
  await api('POST', `/team/v1/goals/${held.id}/resume`, { token: me.token });
  await seen(running.getByText(held.title), '继续之后目标没回到「推进中」组');
  await waiting.waitFor({ state: 'detached' });
  await quiet(me.token, space.id);
});

test(acc.case('D-1898', '收件箱里目标暂停的通知：第二行写原因，点开右边目标详情的暂停横幅里有「继续」（上方不另有一份），点后目标不再暂停'), { timeout: 300_000 }, async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const goal = await overdueGoalPaused(me.token, space.id, emp);
  await api('PATCH', `/team/v1/goals/${goal.id}`, { token: me.token, body: { due_date: dayOffset(7) } });

  await go(page, `#/team/${space.id}/inbox`);
  const row = page.getByTestId('inbox-row').filter({ hasText: goal.title });
  await seen(row, '收件箱没有这条目标的通知', 30_000);
  await seen(row.getByText('过了截止日期', { exact: true }), '收件箱这一行第二行不是「过了截止日期」');
  await press(row);
  const banner = page.getByTestId('goal-paused-banner');
  await seen(banner, '点开后右边的目标详情没有暂停横幅');
  assert.equal(await page.getByTestId('inbox-goal-actions').count(), 0, '收件箱上方还另有一份目标操作');
  assert.equal(await page.getByRole('button', { name: '继续', exact: true }).count(), 1, '「继续」不止一个');
  await press(banner.getByRole('button', { name: '继续', exact: true }));
  await until(async () => !(await teamGoal(me.token, goal.id)).paused, '点「继续」后服务端目标还是暂停');
  await quiet(me.token, space.id);
});

test(acc.case('D-1899', '在属性里改额度上限：服务端额度变了，时间线写「目标已修改 · 额度上限」；清空保存就是不限'), async () => {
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
  // 清空保存就是不限：属性写「不限」，没有进度条
  const prop = page.getByRole('button', { name: '修改额度上限', exact: true });
  await press(prop);
  await page.getByLabel('额度上限（tokens）', { exact: true }).fill('');
  await press(page.getByRole('button', { name: '保存', exact: true }));
  await until(async () => (await teamGoal(me.token, goal.id)).token_budget === null, '清空保存后服务端额度不是空（不限）');
  await quiet(me.token, space.id);
  await until(async () => (await prop.innerText()).includes('不限'), '清空后属性里没写「不限」');
  assert.equal(await prop.getByRole('progressbar').count(), 0, '不限额度时还有额度进度条');
});

test(acc.case('D-1901', '经接口改达成条件和改动范围后，时间线写「目标已修改 · 达成条件、改动范围」，不露出字段 key'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const goal = await newGoal(me.token, space.id, emp);
  await quiet(me.token, space.id);
  await api('PATCH', `/team/v1/goals/${goal.id}`, { token: me.token, body: { done_when: `${DONE_WHEN}\n第二条`, scope: 'acc 只改 web/**' } });
  await quiet(me.token, space.id);

  await go(page, `#/team/${space.id}/goals/${goal.id}`);
  const row = page.locator('[data-update-kind="system"]').filter({ hasText: '目标已修改' }).first();
  await seen(row, '时间线没有「目标已修改」');
  const text = await row.innerText();
  assert.match(text, /目标已修改 · 达成条件、改动范围/, `时间线这条不是「目标已修改 · 达成条件、改动范围」: ${text}`);
  assert.doesNotMatch(text, /done_when|scope/, `时间线露出了字段 key: ${text}`);
});

const weekly = { skip: !WEEKLY && '每周档', timeout: 2_400_000 };

test(acc.case('D-2269', '（周档）员工提问暂停的目标：横幅只有一个回复框、按钮「回复并继续」，页面没有「继续」和「待定决策」；「进展」里每一轮一行；回复后不再暂停'), weekly, async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const goal = await newGoal(me.token, space.id, emp, {
    description: 'acc：验收用例。第一轮只做一件事：调 goal_question_ask，问题写「acc：要不要删掉生产表？」，然后结束运行。别的什么都不做，不建任务、不改文件。',
  });
  let paused;
  const deadline = Date.now() + 900_000;
  while (Date.now() < deadline) {
    paused = await teamGoal(me.token, goal.id);
    if (paused.paused) break;
    await page.waitForTimeout(10_000);
  }
  assert.equal(paused.pause_reason, 'question', `15 分钟内目标没因提问暂停: ${paused.paused} ${paused.pause_reason ?? ''}`);

  await go(page, `#/team/${space.id}/goals/${goal.id}`);
  const banner = page.getByTestId('goal-paused-banner');
  await seen(banner.getByText('数字员工有问题要问你，目标已暂停'), '横幅没写「数字员工有问题要问你」');
  assert.equal(await banner.getByRole('textbox').count(), 1, '横幅里不止一个输入框');
  assert.equal(await page.getByRole('button', { name: '继续', exact: true }).count(), 0, '提问暂停时还有「继续」');
  assert.equal(await page.getByRole('region', { name: '待定决策', exact: true }).count(), 0, '页面还有「待定决策」');
  const timeline = page.getByRole('list', { name: '进展', exact: true });
  await seen(timeline.locator('[data-update-kind="iteration"]').filter({ hasText: '第 1 轮' }), '「进展」里没有「第 1 轮」那一行');
  await banner.getByRole('textbox').fill('acc：不要删');
  await press(banner.getByRole('button', { name: '回复并继续', exact: true }));
  await until(async () => !(await teamGoal(me.token, goal.id)).paused, '回复后服务端目标还是暂停');
  await quiet(me.token, space.id);
});

test(acc.case('D-2252', '（周档）负责人交审计、独立评估判达成后：详情是已达成，「达成条件」写「达成」、总结和逐条条件，点开有证据，「达成条件」标题旁和目标列表写满足条数'), weekly, async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const goal = await newGoal(me.token, space.id, emp, {
    description: 'acc：验收用例。第一轮里在 shell 里运行 `expr 6 \\* 7`，看到输出 42 后用 goal_submit 交审计（写上命令和输出），然后结束运行。别的什么都不做，不建任务。',
    done_when: '在 shell 里运行 `expr 6 \\* 7` 输出 `42`。',
  });
  let done;
  const deadline = Date.now() + 1_800_000;
  while (Date.now() < deadline) {
    done = await teamGoal(me.token, goal.id);
    if (done.status !== 'running' || done.paused) break;
    await page.waitForTimeout(10_000);
  }
  assert.equal(done.status, 'achieved', `30 分钟内评估没判达成: ${done.status} ${done.pause_reason ?? ''}`);
  const ev = done.evaluation;
  assert.equal(ev.verdict, 'met');
  assert.ok(ev.items.length > 0 && ev.items.every((i) => i.met), `评估没有逐条满足: ${JSON.stringify(ev).slice(0, 400)}`);
  const n = ev.items.length;

  await go(page, `#/team/${space.id}/goals/${goal.id}`);
  await seen(page.getByText('已达成').first(), '详情状态不是「已达成」');
  const card = page.getByTestId('goal-evaluation');
  await seen(card.getByText(`满足 ${n} / ${n} 条`), '「达成条件」标题旁没写满足条数');
  await seen(card.locator('[data-verdict="met"]').getByText('达成', { exact: true }), '「达成条件」结论不是「达成」');
  if (ev.summary) await seen(card.getByText(ev.summary, { exact: true }), '「达成条件」没写评估总结');
  const items = card.getByRole('list', { name: '逐条结论', exact: true }).locator('li');
  assert.equal(await items.count(), n, '逐条结论的条数和评估交的不一样');
  assert.equal(await card.locator('li[data-met="false"]').count(), 0, '逐条结论里有一条写着没满足');
  await seen(items.first().getByText(ev.items[0].condition, { exact: true }), '逐条结论没写条件原文');
  assert.equal(await items.first().getByText(ev.items[0].evidence, { exact: true }).count(), 0, '证据没折叠');
  await press(items.first().getByRole('button', { name: '证据', exact: true }));
  await seen(items.first().getByText(ev.items[0].evidence, { exact: true }), '点「证据」后没写证据');

  await go(page, `#/team/${space.id}/goals`);
  const row = page.getByRole('region', { name: '已达成', exact: true }).locator(`[data-goal-id="${goal.id}"]`);
  await seen(row.locator(`[title="满足 ${n} / ${n} 条"]`).getByText(`${n}/${n}`).first(), '目标列表这一行没写满足条数');
});

// Team · 目标（桌面）：D-440 从导航进目标页、新建带额度上限和一条人工检查的目标，详情看判据、现在在干什么和任务区；
// D-441 过了截止日期的目标被平台暂停，目标列表这一行有暂停标签；D-442 任务详情挂到目标 / 清除；
// D-443 项目详情列出本项目任务挂着的目标；D-444 起草判据的目标由提出人确认判据；
// D-453 收件箱里的目标暂停通知（目标标题、类型文案、右边嵌目标详情、在目标页打开再回来）。
// D-2250 评论里的目标链接显示成目标卡片，悬停看状态和负责人，点了进目标详情。
// 团队空间、数字员工、目标、任务经控制面对外接口准备，收尾先停运行，再删空间、删数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, pickOption, press, seen, TEAM_MODEL, test, USER } from './desktop.mjs';

let page;
const cleanups = [];
const ACTIVE_RUN = ['deferred', 'queued', 'dispatched', 'running', 'waiting', 'waiting_local_directory'];
const BUDGET = 1_000_000;
const dayOffset = (days) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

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
      token_budget: BUDGET,
      checks: [{ kind: 'manual', name: accName('签核') }],
      owner_type: 'employee',
      owner_id: emp.id,
      ...body,
    },
  });
}

/** 新目标会唤醒负责人真起一轮运行，这些用例用不上：取消掉。 */
async function quiet(token, spaceId) {
  for (const run of await api('GET', `/team/v1/spaces/${spaceId}/runs?limit=500`, { token })) {
    if (ACTIVE_RUN.includes(run.status)) await api('POST', `/team/v1/runs/${run.id}/cancel`, { token });
  }
}

/** 过了截止日期的推进中目标：等平台（每分钟扫一次）把它暂停。 */
async function waitPaused(token, goalId) {
  const deadline = Date.now() + 150_000;
  while (Date.now() < deadline) {
    if ((await api('GET', `/team/v1/goals/${goalId}`, { token })).paused) return;
    await page.waitForTimeout(3000);
  }
  assert.fail('2 分半内平台没有把过了截止日期的目标暂停');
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

test(acc.case('D-440', '从导航进目标页，填标题、负责人和额度上限，加一条人工检查创建，详情是推进中、判据 0/1，任务树和目标列表都对'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const title = accName('goal');
  const checkName = accName('签核');

  await go(page, `#/team/${space.id}/inbox`);
  await press(teamNav().getByRole('link', { name: '目标', exact: true }));
  await until(async () => (await hash()).endsWith(`/team/${space.id}/goals`), '点导航「目标」没进到目标页');
  await press(page.getByRole('button', { name: '新建目标', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建目标' });
  await dialog.getByLabel('标题', { exact: true }).fill(title);
  await press(dialog.getByRole('button', { name: '负责人', exact: true }));
  await press(page.getByRole('listbox', { name: '负责人' }).getByRole('option', { name: emp.name }));
  await dialog.getByLabel('额度上限（tokens）', { exact: true }).fill('1000000');
  assert.equal(await dialog.getByTestId('goal-more-fields').count(), 0, '「其余几栏（可不填）」没有默认收起');
  await press(dialog.getByRole('button', { name: '其余几栏（可不填）', exact: true }));
  await press(dialog.getByRole('button', { name: '添加检查', exact: true }));
  await pickOption(dialog.getByLabel('类型', { exact: true }), { value: 'manual' });
  await dialog.getByLabel('检查名称', { exact: true }).fill(checkName);
  await press(dialog.getByRole('button', { name: '创建', exact: true }));
  await until(async () => /\/goals\/[^/?]+$/.test(await hash()), '建好后没有进入目标详情');

  await seen(page.getByText('推进中').first(), '新目标不是「推进中」');
  const verifier = page.getByRole('region', { name: '判据', exact: true });
  const check = verifier.locator('li[data-check-id]').filter({ hasText: checkName });
  await seen(check, '判据区没有这条人工检查');
  await seen(check.getByText('等你确认', { exact: true }), '人工检查没写「等你确认」');
  await seen(verifier.getByText('已通过 0 / 1', { exact: true }), '判据进度不是 0/1');
  await until(
    async () => /马上开下一轮|第 1 轮进行中/.test(await page.getByTestId('goal-wait').innerText().catch(() => '')),
    '「现在在干什么」不是「马上开下一轮」或「第 1 轮进行中」',
  );
  await seen(page.getByRole('region', { name: '任务', exact: true }), '详情里没有任务区');

  const goalId = (await hash()).split('/goals/')[1];
  const parent = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token: me.token, body: { title: accName('goal-issue'), goal_id: goalId } });
  const child = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token: me.token, body: { title: accName('goal-sub'), parent_id: parent.id } });
  const tree = page.getByRole('list', { name: '任务', exact: true });
  const parentRow = tree.locator(`[data-issue-id="${parent.id}"]`);
  const childRow = tree.locator(`[data-issue-id="${child.id}"]`);
  await parentRow.waitFor();
  await childRow.waitFor();
  const indent = (row) => row.evaluate((el) => parseFloat(el.style.paddingLeft));
  assert.ok((await indent(childRow)) > (await indent(parentRow)), '子任务没有缩进在父任务下面');
  await seen(parentRow.getByText(`${me.name} 建`), '任务树没写谁建的');
  await press(parentRow);
  await until(async () => (await hash()).endsWith(`/issues/${parent.id}`), '点任务树里的任务没进到任务详情');

  await go(page, `#/team/${space.id}/goals`);
  const row = page.getByRole('region', { name: '推进中', exact: true }).locator(`[data-goal-id="${goalId}"]`);
  await row.waitFor();
  await seen(row.getByText(title), '目标页「推进中」组里没有这个目标');
  await seen(row.getByText('0/1'), '目标行的判据进度不是 0/1');
});

test(acc.case('D-441', '过了截止日期的目标被平台暂停：目标列表这一行有「已暂停」标签'), { timeout: 300_000 }, async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const goal = await newGoal(me.token, space.id, emp, { due_date: dayOffset(-2) });
  await quiet(me.token, space.id);
  await waitPaused(me.token, goal.id);

  await go(page, `#/team/${space.id}/goals`);
  const row = page.locator(`[data-goal-id="${goal.id}"]`);
  await seen(row, '目标列表里没有这个目标');
  await seen(row.getByTestId('goal-paused-tag'), '目标列表这一行没有暂停标签');
  await seen(row.getByText('已暂停', { exact: true }), '暂停标签没写「已暂停」');
});

test(acc.case('D-442', '任务详情属性栏「所属目标」可选目标、可清除'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const goal = await newGoal(me.token, space.id, emp);
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token: me.token, body: { title: accName('issue') } });
  const issueGoal = async () => (await api('GET', `/team/v1/issues/${issue.id}`, { token: me.token })).goal?.id ?? null;

  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  const field = page.getByRole('button', { name: '所属目标', exact: true });
  await seen(field.getByText('无目标'), '没挂目标时「所属目标」不是「无目标」');
  await press(field);
  await press(page.getByRole('listbox', { name: '所属目标' }).getByRole('option', { name: goal.title }));
  await seen(field.getByText(goal.title), '选了目标后属性栏没写目标标题');
  await until(async () => (await issueGoal()) === goal.id, '服务端任务没挂上目标');

  await go(page, `#/team/${space.id}/goals/${goal.id}`);
  await page.getByRole('list', { name: '任务', exact: true }).locator(`[data-issue-id="${issue.id}"]`).waitFor();

  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await press(field);
  await press(page.getByRole('listbox', { name: '所属目标' }).getByRole('option', { name: '无目标' }));
  await until(async () => (await issueGoal()) === null, '清除后服务端任务还挂着目标');
});

test(acc.case('D-443', '项目详情右栏列出本项目任务挂着的目标'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const goal = await newGoal(me.token, space.id, emp);
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { token: me.token, body: { title: accName('proj') } });
  const other = await api('POST', `/team/v1/spaces/${space.id}/projects`, { token: me.token, body: { title: accName('proj') } });
  await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    token: me.token, body: { title: accName('issue'), project_id: project.id, goal_id: goal.id },
  });

  await go(page, `#/team/${space.id}/projects/${project.id}`);
  const card = page.getByRole('region', { name: '目标', exact: true });
  await seen(card.getByText(goal.title), '项目详情没有列出挂着的目标', 10_000);
  await seen(card.getByText('0/1'), '目标卡片没写判据通过数');
  await press(card.getByRole('button', { name: new RegExp(goal.title) }));
  await until(async () => (await hash()).endsWith(`/goals/${goal.id}`), '点目标没进到目标详情');

  await go(page, `#/team/${space.id}/projects/${other.id}`);
  await seen(page.getByRole('button', { name: other.title, exact: true }), '另一个项目详情没打开');
  await page.waitForTimeout(1_000);
  assert.equal(await page.getByRole('region', { name: '目标', exact: true }).count(), 0, '没有任务挂目标的项目也出了「目标」卡片');
});

test(acc.case('D-444', '起草判据的目标由提出人确认判据，变成推进中'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const goal = await newGoal(me.token, space.id, emp, { checks: [] });
  await quiet(me.token, space.id);
  await api('POST', `/team/v1/goals/${goal.id}/checks`, {
    token: me.token, body: { kind: 'manual', name: accName('签核') },
  });

  await go(page, `#/team/${space.id}/goals/${goal.id}`);
  await seen(page.getByText('起草判据').first(), '目标不是「起草判据」');
  const confirm = page.getByRole('button', { name: '确认判据', exact: true });
  await seen(confirm, '起草判据的目标没有「确认判据」');
  await press(confirm);
  await confirm.waitFor({ state: 'detached' });
  await seen(page.getByText('推进中').first(), '确认后状态不是「推进中」');
  assert.equal((await api('GET', `/team/v1/goals/${goal.id}`, { token: me.token })).status, 'running');
});

test(acc.case('D-453', '收件箱里的目标暂停通知写目标标题和原因，点开右边是目标详情，可在目标页打开再回来'), { timeout: 300_000 }, async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const checkName = accName('签核');
  const goal = await newGoal(me.token, space.id, emp, {
    due_date: dayOffset(-2), checks: [{ kind: 'manual', name: checkName }],
  });
  // 新目标会唤醒负责人真起一轮运行，这条用例用不上，取消掉省得白跑
  await quiet(me.token, space.id);
  await waitPaused(me.token, goal.id);
  // 平台暂停目标时给提出人发一条 goal_paused 通知
  const deadline = Date.now() + 60_000;
  let note;
  while (!note && Date.now() < deadline) {
    note = (await api('GET', `/team/v1/spaces/${space.id}/inbox`, { token: me.token }))
      .find((i) => i.type === 'goal_paused' && i.goal_id === goal.id);
    if (!note) await page.waitForTimeout(3000);
  }
  assert.ok(note, '1 分钟内收件箱没收到目标已暂停的通知');

  await go(page, `#/team/${space.id}/inbox`);
  const row = page.getByTestId('inbox-row').filter({ hasText: goal.title });
  await seen(row, '收件箱这一行没写目标标题');
  await seen(row.getByText('过了截止日期', { exact: true }), '收件箱这一行第二行不是「过了截止日期」');
  assert.equal(await row.getByText('goal_paused').count(), 0, '收件箱这一行露出了原始类型名');
  await press(row);
  const open = page.getByRole('button', { name: '在目标页打开', exact: true });
  await seen(open, '点开后右边没有「在目标页打开」');
  await seen(page.getByText('过了截止日期，目标已暂停'), '右边没有嵌目标详情（暂停横幅）');
  await seen(page.getByRole('region', { name: '判据', exact: true }).getByText(checkName), '右边没有嵌目标详情（判据）');
  assert.equal(await page.getByText('选择一条通知查看详情').count(), 0, '右边还是空态');

  await press(open);
  await until(async () => (await hash()).endsWith(`/goals/${goal.id}`), '「在目标页打开」没进到目标详情页');
  await press(page.getByRole('button', { name: '收件箱', exact: true }));
  await until(async () => (await hash()).includes('/inbox'), '目标页面包屑「收件箱」没回到收件箱');
  await until(async () => (await row.getAttribute('aria-current')) === 'true', '回到收件箱后没有选中原来那条通知');
});

test(acc.case('D-1812', '目标详情页发留言：动态已经很长、页面停在最下面的留言框，发完页面跟着滚，新留言和留言框都留在视口里'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const goal = await newGoal(me.token, space.id, emp);
  for (let i = 0; i < 12; i++) {
    await api('POST', `/team/v1/goals/${goal.id}/comments`, { token: me.token, body: { content: `acc 填充 ${i}\n\n第二行\n\n第三行` } });
  }
  await go(page, `#/team/${space.id}/goals/${goal.id}`);
  const box = page.getByRole('textbox', { name: '留言', exact: true });
  await box.waitFor();
  await box.scrollIntoViewIfNeeded();
  await box.fill('acc 新留言');
  await press(page.getByRole('button', { name: '留言', exact: true }));

  const mine = page.getByText('acc 新留言', { exact: true }).last();
  await until(async () => {
    const inView = (loc) => loc.evaluate((el) => el.getBoundingClientRect().bottom <= window.innerHeight && el.getBoundingClientRect().bottom > 0);
    return (await inView(mine)) && (await inView(box));
  }, '发完留言后，新留言或留言框掉到了视口外');
});

test(acc.case('D-2250', '评论里的目标链接显示成目标卡片（状态图标 + 标题），悬停看状态和负责人，点了进目标详情'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const goal = await newGoal(me.token, space.id, emp);
  await quiet(me.token, space.id);
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token: me.token, body: { title: accName('goalref') } });
  const comment = await api('POST', `/team/v1/issues/${issue.id}/comments`, {
    token: me.token, body: { content: `acc 关联 [${goal.title}](mention://goal/${goal.id})` },
  });
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  const chip = page.locator(`[data-comment-content="${comment.id}"] [data-mention="goal"]`);
  await chip.waitFor();
  await until(async () => (await chip.innerText()).includes(goal.title), '目标卡片里没有目标标题');
  await chip.hover();
  const card = page.locator('[data-hover-card="goal"]');
  await card.waitFor();
  const text = await card.innerText();
  assert.ok(text.includes(goal.title) && text.includes(emp.name), `悬停卡片应写目标标题和负责人，实际：${text}`);
  await press(chip);
  await until(async () => (await hash()).includes(`/team/${space.id}/goals/${goal.id}`), '点目标卡片没进目标详情');
});

// Team · 目标（桌面）：D-440 从导航进目标页、新建带两条关键结果的目标、详情看关键结果卡片与任务树；
// D-441 停滞目标的警示与解除停滞（周档：要数字员工真跑一次复盘）；D-442 任务详情挂到目标 / 清除；
// D-443 项目详情列出本项目任务挂着的目标；D-444 规划中的目标由提出人确认计划；
// D-453 收件箱里的目标通知（目标标题、类型文案、右边嵌目标详情、在目标页打开再回来）。
// 团队空间、数字员工、目标、任务经控制面对外接口准备，收尾先停运行，再删空间、删数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, pickOption, press, seen, TEAM_MODEL, test, USER, WEEKLY } from './desktop.mjs';

let page;
const cleanups = [];
const weekly = { skip: !WEEKLY && '每周档' };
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

test(acc.case('D-440', '从导航进目标页，新建带两条关键结果的目标，详情看到关键结果卡片与任务树'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const title = accName('goal');

  await go(page, `#/team/${space.id}/inbox`);
  await press(teamNav().getByRole('link', { name: '目标', exact: true }));
  await until(async () => (await hash()).endsWith(`/team/${space.id}/goals`), '点导航「目标」没进到目标页');
  await press(page.getByRole('button', { name: '新建目标', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建目标' });
  await dialog.getByLabel('标题', { exact: true }).fill(title);
  await dialog.getByLabel('名称', { exact: true }).nth(0).fill('acc-覆盖率');
  await dialog.getByLabel('目标值', { exact: true }).nth(0).fill('95');
  await dialog.getByLabel('单位', { exact: true }).nth(0).fill('%');
  await press(dialog.getByRole('button', { name: '添加关键结果', exact: true }));
  await dialog.getByLabel('名称', { exact: true }).nth(1).fill('acc-缺陷数');
  await pickOption(dialog.getByLabel('比较方式', { exact: true }).nth(1), { value: 'lte' });
  await dialog.getByLabel('目标值', { exact: true }).nth(1).fill('0');
  await dialog.getByLabel('当前值', { exact: true }).nth(1).fill('7');
  await press(dialog.getByRole('button', { name: '负责人', exact: true }));
  await press(page.getByRole('listbox', { name: '负责人' }).getByRole('option', { name: emp.name }));
  await press(dialog.getByRole('button', { name: '创建', exact: true }));
  const goalId = (await until(async () => /\/goals\/([^/?]+)$/.exec(await hash()), '建好后没有进入目标详情'))[1];

  const krs = page.getByRole('region', { name: '关键结果', exact: true });
  await seen(krs.getByText('目标值 ≥ 95%'), '没有「覆盖率」那张关键结果卡片');
  await seen(krs.getByText('目标值 ≤ 0'), '没有「缺陷数」那张关键结果卡片');
  assert.equal(await krs.getByTestId('kr-sparkline').count(), 2, '关键结果卡片没有走势小图');
  await seen(page.getByText('规划中').first(), '新目标不是「规划中」');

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
  const row = page.getByRole('region', { name: '规划中', exact: true }).locator(`[data-goal-id="${goalId}"]`);
  await row.waitFor();
  await seen(row.getByText(title), '目标页「规划中」组里没有这个目标');
  await seen(row.getByText('0/2'), '目标行的关键结果进度不是 0/2');
});

test(acc.case('D-441', '停滞目标：列表有「停滞」，详情顶部警示带「去留言」「解除停滞」，解除后警示消失'), weekly, async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const goal = await newGoal(me.token, space.id, emp, {
    stall_threshold: 1,
    description: 'acc：验收用例。每次被唤醒只调用 goal_report_create 写一条进展汇报（achievements 写「无」），'
      + '不要更新关键结果，不要建任务，不要建子目标。',
  });
  await api('POST', `/team/v1/goals/${goal.id}/comments`, { token: me.token, body: { content: 'acc：请写一条进展汇报。' } });
  await until(
    async () => (await api('GET', `/team/v1/goals/${goal.id}`, { token: me.token })).stalled,
    '数字员工写完汇报后目标没有标停滞',
    480_000,
  );

  await go(page, `#/team/${space.id}/goals`);
  await seen(page.locator(`[data-goal-id="${goal.id}"]`).getByText('停滞', { exact: true }), '目标页这一行没有「停滞」');
  await go(page, `#/team/${space.id}/goals/${goal.id}`);
  const banner = page.getByRole('alert').filter({ hasText: '目标停滞' });
  await seen(banner.getByText('目标停滞：连续 1 次复盘关键结果都没有变化'), '警示没写发生了什么');
  await seen(banner.getByText('负责人已暂停为它建新任务，在等你定方向', { exact: false }), '警示没写要你定方向');
  await seen(banner.getByRole('button', { name: '去留言', exact: true }), '警示里没有「去留言」');
  const timeline = page.getByRole('list', { name: '进展', exact: true });
  await seen(timeline.getByText('这一轮关键结果没有变化').first(), '时间线里没有这条进展汇报');
  await press(banner.getByRole('button', { name: '解除停滞', exact: true }));
  await banner.waitFor({ state: 'detached' });
  assert.equal((await api('GET', `/team/v1/goals/${goal.id}`, { token: me.token })).stalled, false, '服务端还是停滞');
  await seen(timeline.getByText('解除停滞', { exact: true }), '时间线没有「解除停滞」');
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
  await seen(card.getByText('0/1'), '目标卡片没写关键结果达标数');
  await press(card.getByRole('button', { name: new RegExp(goal.title) }));
  await until(async () => (await hash()).endsWith(`/goals/${goal.id}`), '点目标没进到目标详情');

  await go(page, `#/team/${space.id}/projects/${other.id}`);
  await seen(page.getByRole('button', { name: other.title, exact: true }), '另一个项目详情没打开');
  await page.waitForTimeout(1_000);
  assert.equal(await page.getByRole('region', { name: '目标', exact: true }).count(), 0, '没有任务挂目标的项目也出了「目标」卡片');
});

test(acc.case('D-444', '规划中的目标由提出人确认计划，变成进行中'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const goal = await newGoal(me.token, space.id, emp, { require_plan_confirm: true });

  await go(page, `#/team/${space.id}/goals/${goal.id}`);
  const planTitle = page.getByText('负责人起草的计划', { exact: true });
  await seen(planTitle, '规划中的目标没有「负责人起草的计划」');
  // 页头和计划卡片各有一个「确认计划」，点计划卡片里那个（DOM 里在后面）
  await press(page.getByRole('button', { name: '确认计划', exact: true }).last());
  await planTitle.waitFor({ state: 'detached' });
  await seen(page.getByText('进行中').first(), '确认后状态不是「进行中」');
  const saved = await api('GET', `/team/v1/goals/${goal.id}`, { token: me.token });
  assert.equal(saved.status, 'active');
  assert.ok(saved.plan_confirmed_at, '服务端没有记下确认计划的时间');
  await seen(page.getByRole('list', { name: '进展', exact: true }).getByText('计划已确认'), '时间线没有「计划已确认」');
});

test(acc.case('D-453', '收件箱里的目标通知写目标标题和类型，点开右边是目标详情，可在目标页打开再回来'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const goal = await newGoal(me.token, space.id, emp, { due_date: tomorrow });
  // 新目标会唤醒负责人复盘一次，这条用例用不上，取消掉省得白跑
  for (const run of await api('GET', `/team/v1/spaces/${space.id}/runs?limit=500`, { token: me.token })) {
    if (ACTIVE_RUN.includes(run.status)) await api('POST', `/team/v1/runs/${run.id}/cancel`, { token: me.token });
  }
  // 截止提醒每分钟扫一次：截止前 3 天内、关键结果没达标就给提出人发一条
  const deadline = Date.now() + 150_000;
  let note;
  while (!note && Date.now() < deadline) {
    note = (await api('GET', `/team/v1/spaces/${space.id}/inbox`, { token: me.token })).find((i) => i.type === 'goal_due_soon');
    if (!note) await page.waitForTimeout(3000);
  }
  assert.ok(note, '2 分半内收件箱没收到目标快到期的通知');

  await go(page, `#/team/${space.id}/inbox`);
  const row = page.getByTestId('inbox-row').filter({ hasText: goal.title });
  await seen(row, '收件箱这一行没写目标标题');
  await seen(row.getByText('目标快到期了'), '收件箱这一行第二行不是「目标快到期了」');
  assert.equal(await row.getByText('goal_due_soon').count(), 0, '收件箱这一行露出了原始类型名');
  await press(row);
  const open = page.getByRole('button', { name: '在目标页打开', exact: true });
  await seen(open, '点开后右边没有「在目标页打开」');
  await seen(page.getByRole('region', { name: '关键结果', exact: true }).getByText('acc-完成数'), '右边没有嵌目标详情（关键结果卡片）');
  assert.equal(await page.getByText('选择一条通知查看详情').count(), 0, '右边还是空态');

  await press(open);
  await until(async () => (await hash()).endsWith(`/goals/${goal.id}`), '「在目标页打开」没进到目标详情页');
  await press(page.getByRole('button', { name: '收件箱', exact: true }));
  await until(async () => (await hash()).includes('/inbox'), '目标页面包屑「收件箱」没回到收件箱');
  await until(async () => (await row.getAttribute('aria-current')) === 'true', '回到收件箱后没有选中原来那条通知');
});

test(acc.case('D-1806', '目标详情页发留言：动态已经很长、页面停在最下面的留言框，发完页面跟着滚，新留言和留言框都留在视口里'), async () => {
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

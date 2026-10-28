// Team · 自动化：D-234 从模板建自动化（时间表预览、列表行、页签）；D-235 详情页的 Webhook、立即运行、暂停、协作者、删除；
// D-361 新建弹窗里选模板、每年的时间表和人话预览、改过后 Esc 先确认、「添加 Webhook」先配置再生成；D-367 面包屑、暂停态、
// 规则版本的暂停 / 恢复、默认时区和时区常用组、远期运行的「约 N 个月 / 年后」；D-754 Webhook 投递详情弹窗、在弹窗里重放、
// 运行历史里 Webhook 运行的事件预览；D-1340 列表行「⋯」菜单和右键菜单；D-1341 仅运行的运行记录「查看执行日志」；
// D-1342 运行历史里「已跳过」折叠成一行；D-1540 立即运行被跳过弹黄色中文提醒；D-1541 间隔加时间窗口；D-1542 数字框 ↑↓ 步进和边界；D-1543 编辑自动化弹窗里直接改时间表。
// 团队空间、数字员工、临时号经控制面对外接口准备；自动化触发出来的运行立刻经接口停掉，收尾删空间、删 AI 账号和临时号。
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, TEAM_MODEL, test, USER } from './desktop.mjs';

let page;
const cleanups = [];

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
  return { token: String(r.node_token), userId: String(r.user.id) };
}

/** 团队空间 + 一个「整个团队空间」可调用的数字员工；收尾先删空间，再删数字员工的 AI 账号。 */
async function spaceWithEmployee(token) {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  cleanups.push(async () => {
    await api('DELETE', `/team/v1/spaces/${space.id}`, { token });
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  return { space, emp };
}

/** 停掉这条自动化触发出来的运行，不让数字员工真跑。 */
async function stopRuns(token, autopilotId) {
  for (const row of await api('GET', `/team/v1/autopilots/${autopilotId}/runs`, { token })) {
    if (!row.run_id) continue;
    const run = await api('GET', `/team/v1/runs/${row.run_id}`, { token });
    if (['deferred', 'queued', 'dispatched', 'running', 'waiting_local_directory'].includes(run.status)) {
      await api('POST', `/team/v1/runs/${row.run_id}/cancel`, { token });
    }
  }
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

async function until(pred, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(200);
  }
  assert.fail(label);
}

const TEMPLATE_TITLES = ['每日新闻摘要', 'PR review 提醒', 'Bug 分诊', '每周进度报告', '依赖审计', '文档检查'];

test(acc.case('D-234', '自动化：空状态 6 个模板，从「每日新闻摘要」建仅运行 + 每天 09:00，详情与列表都对'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  await go(page, `#/team/${space.id}/autopilots`);
  for (const title of TEMPLATE_TITLES) await page.getByText(title, { exact: true }).waitFor();
  await seen(page.getByRole('radio', { name: '自动化', exact: true }), '缺少「自动化」页签');
  await seen(page.getByRole('radio', { name: '唤醒', exact: true }), '缺少「唤醒」页签');

  await press(page.getByText('每日新闻摘要', { exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建自动化' });
  assert.equal(await dialog.getByLabel('名称', { exact: true }).inputValue(), '每日新闻摘要');
  // 编辑器内容比对话框晚一拍渲染
  await until(async () => (await dialog.getByRole('group', { name: 'Runbook', exact: true }).innerText()).length > 20, 'Runbook 没有预填');
  await press(dialog.getByRole('button', { name: '执行者', exact: true }));
  await press(page.getByRole('option', { name: emp.name, exact: true }));
  await press(dialog.getByRole('radio', { name: '仅运行', exact: true }));
  await press(dialog.getByRole('button', { name: '重复', exact: true }));
  await press(page.getByRole('option', { name: '每天', exact: true }));
  await dialog.getByLabel('时间', { exact: true }).fill('09:00');
  const upcoming = dialog.getByLabel('接下来', { exact: true }).getByRole('listitem');
  await until(async () => (await upcoming.count()) === 3, '「接下来」没有列出 3 个时间');
  await press(dialog.getByRole('button', { name: '创建自动化', exact: true }));
  await until(async () => /\/autopilots\/[^/]+$/.test(await hash()), '建好后没有进入详情');
  const autopilotId = (await hash()).split('/').pop();
  cleanups.push(() => api('DELETE', `/team/v1/autopilots/${autopilotId}`, { token: me.token }));

  const triggers = page.getByRole('region', { name: '触发器' });
  await triggers.getByText('0 9 * * *').waitFor();
  await seen(triggers.getByText(/^下次：/), '触发器没有显示下次运行时间');

  await go(page, `#/team/${space.id}/autopilots`);
  const row = page.getByRole('row').filter({ hasText: '每日新闻摘要' });
  await row.waitFor();
  for (const text of [emp.name, '仅运行', '启用', '时间表']) {
    await seen(row.getByText(text, { exact: true }).first(), `列表行缺少「${text}」`);
  }
});

test(acc.case('D-235', '自动化详情：Webhook URL 遮挡与显示、立即运行、暂停、协作者、删除'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const username = accName('tmp').replace(/-/g, '_');
  const created = await admin('admin_operator_create', { username, display_name: username, node_id: 'node_a' });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: username });
  });
  await api('POST', `/team/v1/spaces/${space.id}/members`, {
    token: me.token, body: { user_id: String(created.operator.id), role: 'member' },
  });
  const ap = await api('POST', `/team/v1/spaces/${space.id}/autopilots`, {
    token: me.token,
    body: { title: accName('ap'), description: 'acc：验收用例，什么都不用做。', assignee_type: 'employee',
      assignee_id: emp.id, execution_mode: 'run_only' },
  });
  cleanups.push(() => stopRuns(me.token, ap.id));

  await go(page, `#/team/${space.id}/autopilots/${ap.id}`);
  await press(page.getByRole('button', { name: '添加 Webhook', exact: true }));
  await press(page.getByRole('dialog', { name: '添加 Webhook' }).getByRole('button', { name: '保存', exact: true }));
  const url = page.getByRole('button', { name: 'Webhook URL', exact: true });
  await until(async () => (await url.textContent()).includes('/team/hooks/autopilots/awt_••••'), 'URL 没有默认遮挡');
  await press(page.getByRole('button', { name: '显示 URL', exact: true }));
  const full = await url.textContent();
  assert.ok(full.startsWith(`${CP_URL}/team/hooks/autopilots/awt_`) && !full.includes('••••'), `完整地址不对: ${full}`);

  await press(page.getByRole('button', { name: '立即运行', exact: true }));
  const history = page.getByRole('region', { name: '运行历史' });
  await history.getByText('手动', { exact: true }).waitFor();
  await stopRuns(me.token, ap.id);

  await press(page.getByRole('switch', { name: '启用自动化', exact: true }));
  await page.getByRole('heading', { level: 1 }).getByText('已暂停', { exact: true }).waitFor();
  assert.ok(await page.getByRole('button', { name: '立即运行', exact: true }).isDisabled(), '暂停后「立即运行」还能点');

  const access = page.getByRole('region', { name: '协作者' });
  await press(access.getByRole('button', { name: '添加成员', exact: true }));
  await press(page.getByRole('option', { name: username, exact: true }));
  await access.getByText(username, { exact: true }).waitFor();

  await press(page.getByRole('button', { name: '删除自动化', exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }));
  await until(async () => (await hash()).endsWith(`/team/${space.id}/autopilots`), '删除后没有回到列表');
  await page.getByText(ap.title, { exact: true }).waitFor({ state: 'detached' });
  const left = await api('GET', `/team/v1/spaces/${space.id}/autopilots`, { token: me.token });
  assert.ok(!left.some((a) => a.id === ap.id), '服务端列表里还有删除的自动化');
});

test(acc.case('D-361', '新建自动化弹窗：列表不空也能选模板，每年的时间表有人话预览，改过后 Esc 先确认；Webhook 先配置再生成'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const first = await api('POST', `/team/v1/spaces/${space.id}/autopilots`, {
    token: me.token,
    body: { title: accName('ap'), description: 'acc：验收用例，什么都不用做。', assignee_type: 'employee',
      assignee_id: emp.id, execution_mode: 'run_only' },
  });
  cleanups.push(() => api('DELETE', `/team/v1/autopilots/${first.id}`, { token: me.token }));

  await go(page, `#/team/${space.id}/autopilots`);
  await page.getByText(first.title, { exact: true }).waitFor();
  await press(page.getByRole('button', { name: '新建自动化', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建自动化' });
  await press(dialog.getByRole('radio', { name: '模板', exact: true }));
  await press(dialog.getByText('每周进度报告', { exact: true }));
  assert.equal(await dialog.getByLabel('名称', { exact: true }).inputValue(), '每周进度报告');
  // 编辑器内容比对话框晚一拍渲染
  await until(async () => (await dialog.getByRole('group', { name: 'Runbook', exact: true }).innerText()).length > 20, 'Runbook 没有预填');
  await until(async () => (await dialog.getByRole('button', { name: '执行者', exact: true }).innerText()).includes(emp.name),
    '空间里只有一个数字员工，从模板进来没有直接选上');

  await press(dialog.getByRole('button', { name: '重复', exact: true }));
  await press(page.getByRole('option', { name: '每年', exact: true }));
  await press(dialog.getByRole('button', { name: '月份', exact: true }));
  await press(page.getByRole('option', { name: '3 月', exact: true }));
  await press(dialog.getByRole('button', { name: '日期', exact: true }));
  await press(page.getByRole('option', { name: '15 日', exact: true }));
  await dialog.getByLabel('时间', { exact: true }).fill('08:30');
  await dialog.getByText('每年 3 月 15 日 08:30', { exact: true }).waitFor();
  await seen(dialog.getByRole('button', { name: '编辑 cron', exact: true }).getByText('30 8 15 3 *'), '预览里没有小号 cron');
  const upcoming = dialog.getByLabel('接下来', { exact: true }).getByRole('listitem');
  await until(async () => (await upcoming.count()) > 0 && /后$/.test((await upcoming.first().innerText()).trim()),
    '「接下来」没有写距现在多久');

  await page.keyboard.press('Escape');
  const discard = page.getByRole('alertdialog').filter({ hasText: '放弃这条自动化？' });
  await discard.waitFor();
  await press(discard.getByRole('button', { name: '继续编辑', exact: true }));
  await discard.waitFor({ state: 'detached' });
  assert.equal(await dialog.getByLabel('名称', { exact: true }).inputValue(), '每周进度报告', '取消放弃后表单被清空了');

  await press(dialog.getByRole('button', { name: '创建自动化', exact: true }));
  await until(async () => /\/autopilots\/[^/]+$/.test(await hash()) && !(await hash()).endsWith(first.id), '建好后没有进入详情');
  const autopilotId = (await hash()).split('/').pop();
  cleanups.push(() => api('DELETE', `/team/v1/autopilots/${autopilotId}`, { token: me.token }));
  const triggers = page.getByRole('region', { name: '触发器' });
  await triggers.getByText(/^每年 3 月 15 日 08:30/).waitFor();
  await seen(triggers.getByText('30 8 15 3 *', { exact: true }), '触发器卡片没有小号 cron');

  await press(page.getByRole('button', { name: '添加 Webhook', exact: true }));
  const hookDialog = page.getByRole('dialog', { name: '添加 Webhook' });
  await seen(hookDialog.getByText('事件过滤', { exact: true }), '「添加 Webhook」没有先给配置');
  await press(hookDialog.getByRole('button', { name: '取消', exact: true }));
  await hookDialog.waitFor({ state: 'detached' });
  const saved = await api('GET', `/team/v1/autopilots/${autopilotId}`, { token: me.token });
  assert.deepEqual(saved.triggers.map((tr) => tr.kind), ['schedule'], '取消配置后还是多出了 Webhook 触发器');

  await go(page, `#/team/${space.id}/autopilots`);
  const row = page.getByRole('row').filter({ hasText: '每周进度报告' });
  await row.waitFor();
  await seen(row.getByText('时间表', { exact: true }), '列表行缺少触发器类型');
  await seen(row.getByText(/^每年 3 月 15 日 08:30/), '列表行的触发器没有人话描述');
});


test(acc.case('D-367', '自动化详情有「自动化 ›」面包屑，暂停时触发器写「自动化已暂停」、规则版本分开写暂停 / 恢复；新建弹窗时区默认上海、常用组置顶，远的运行写「约 N 个月 / 年后」'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const ap = await api('POST', `/team/v1/spaces/${space.id}/autopilots`, {
    token: me.token,
    body: { title: accName('ap'), description: 'acc：验收用例，什么都不用做。', assignee_type: 'employee',
      assignee_id: emp.id, execution_mode: 'run_only',
      triggers: [{ kind: 'schedule', cron_expression: '0 9 * * *', timezone: 'Asia/Shanghai' }] },
  });
  cleanups.push(() => api('DELETE', `/team/v1/autopilots/${ap.id}`, { token: me.token }));

  await go(page, `#/team/${space.id}/autopilots/${ap.id}`);
  const title = page.getByRole('heading', { level: 1 });
  await title.getByText(ap.title, { exact: true }).waitFor();
  await press(title.getByRole('button', { name: '自动化', exact: true }));
  await until(async () => (await hash()).endsWith(`/team/${space.id}/autopilots`), '点面包屑没有回到列表');

  await go(page, `#/team/${space.id}/autopilots/${ap.id}`);
  const triggers = page.getByRole('region', { name: '触发器' });
  await seen(triggers.getByText(/^下次：/), '启用时触发器没有下次运行时间');
  const versions = page.getByRole('region', { name: '规则版本' }).getByRole('listitem');
  await press(page.getByRole('switch', { name: '启用自动化', exact: true }));
  await triggers.getByText('自动化已暂停', { exact: true }).waitFor();
  assert.equal(await triggers.getByText(/^下次：/).count(), 0, '暂停后触发器还显示下次运行');
  await until(async () => (await versions.first().innerText()).includes('暂停'), '规则版本最新一条没写「暂停」');
  await press(page.getByRole('switch', { name: '启用自动化', exact: true }));
  await until(async () => (await versions.first().innerText()).includes('恢复'), '规则版本最新一条没写「恢复」');

  await go(page, `#/team/${space.id}/autopilots`);
  await press(page.getByRole('button', { name: '新建自动化', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建自动化' });
  const zone = dialog.getByRole('button', { name: '时区', exact: true });
  const zoneText = await zone.innerText();
  assert.ok(zoneText.includes('上海') && zoneText.includes('GMT+8'), `时区默认不是上海：${zoneText}`);
  await press(zone);
  const list = page.getByRole('listbox', { name: '时区' });
  const head = (await list.innerText()).split('\n').map((x) => x.trim()).filter(Boolean).slice(0, 12).join('|');
  assert.ok(head.startsWith('当前选中') && head.includes('常用') && head.indexOf('常用') < head.indexOf('东京')
    && head.includes('纽约'), `时区下拉顶部不对：${head}`);
  await press(list.getByRole('option').first()); // 选回当前的上海，收起下拉、表单不变
  await list.waitFor({ state: 'detached' });

  await press(dialog.getByRole('button', { name: '重复', exact: true }));
  await press(page.getByRole('option', { name: '每年', exact: true }));
  const month = ((new Date().getMonth() + 3) % 12) + 1;
  await press(dialog.getByRole('button', { name: '月份', exact: true }));
  await press(page.getByRole('option', { name: `${month} 月`, exact: true }));
  const upcoming = dialog.getByLabel('接下来', { exact: true }).getByRole('listitem');
  await until(async () => (await upcoming.count()) === 3 && /约 \d+ 个月后$/.test((await upcoming.first().innerText()).trim())
    && /约 \d+ 年后$/.test((await upcoming.last().innerText()).trim()), '「接下来」没有换算成「约 N 个月 / 年后」');
});

// D-375 列表短时间、窄视口两行、唤醒页签人话与计数；D-376 运行历史的失败原因用任务页文案（每周档）。
import { WEEKLY } from './desktop.mjs';

/** 把页面视口模拟成 width × height 跑 fn（只改渲染视口，不动 dev 窗口本身），跑完还原。 */
async function withViewport(width, height, fn) {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 0, mobile: false });
    await fn();
  } finally {
    await cdp.send('Emulation.clearDeviceMetricsOverride');
    await cdp.detach();
  }
}

test(acc.case('D-375', '自动化列表时间用短格式，窄视口名称下写执行者和时间表、状态只留开关；唤醒页签规则写人话、页头计数跟着页签'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const ap = await api('POST', `/team/v1/spaces/${space.id}/autopilots`, {
    token: me.token,
    body: { title: accName('ap'), description: 'acc：验收用例，什么都不用做。', assignee_type: 'employee',
      assignee_id: emp.id, execution_mode: 'run_only',
      triggers: [{ kind: 'schedule', cron_expression: '0 9 1 1 *', timezone: 'Asia/Shanghai' }] },
  });
  cleanups.push(() => api('DELETE', `/team/v1/autopilots/${ap.id}`, { token: me.token }));
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token: me.token, body: { title: accName('issue') } });
  const wakeups = `/team/v1/issues/${issue.id}/wakeups`;
  await api('POST', wakeups, { token: me.token, body: { employee_id: emp.id, instruction: 'acc-年度检查', kind: 'cron',
    cron_expression: '0 9 1 1 *', timezone: 'Asia/Shanghai' } });
  await api('POST', wakeups, { token: me.token, body: { employee_id: emp.id, instruction: 'acc-每小时看看', kind: 'every',
    interval_seconds: 3600 } });

  await go(page, `#/team/${space.id}/autopilots`);
  const row = page.getByRole('row').filter({ hasText: ap.title });
  await withViewport(1400, 900, async () => {
    await row.waitFor();
    await until(async () => (await row.getByRole('cell').count()) === 9, '宽视口列表不是 9 列');
    const cells = (await row.getByRole('cell').allInnerTexts()).map((x) => x.trim());
    assert.match(cells[6], /^(\d{4}年)?1月1日 09:00$/, `下次运行不是短格式：${cells[6]}`);
    assert.match(cells[8], /^\d{1,2}月\d{1,2}日 \d{2}:\d{2}$/, `创建时间不是「10月26日 05:49」格式：${cells[8]}`);
  });
  await withViewport(900, 800, async () => {
    await until(async () => (await row.getByRole('cell').count()) === 3, '窄视口列表没有收成 名称 / 状态 / 下次运行 三列');
    const name = await row.getByRole('cell').first().innerText();
    assert.ok(name.includes(ap.title) && name.includes(`${emp.name} · 每年 1 月 1 日 09:00`), `名称下没有「执行者 · 时间表」：${name}`);
    assert.equal(await row.getByText('仅运行', { exact: true }).count(), 0, '窄视口还显示模式');
    assert.equal(await row.getByText('启用', { exact: true }).count(), 0, '窄视口状态还带文字');
    await seen(row.getByRole('switch'), '窄视口状态列没有开关');
  });

  await seen(page.getByText('共 1 条', { exact: true }), '自动化页签页头没有「共 1 条」');
  await press(page.getByRole('radio', { name: '唤醒', exact: true }));
  const inventory = await api('GET', `/team/v1/spaces/${space.id}/wakeups?scope=active`, { token: me.token });
  assert.equal(inventory.total, 2, `唤醒清单不是 2 条：${inventory.total}`);
  await seen(page.getByText('共 2 条', { exact: true }), '唤醒页签页头没有跟着变成「共 2 条」');
  const rule = page.getByTestId('wakeup-inventory-row').filter({ hasText: '每年' });
  await seen(rule.getByText('每年 1 月 1 日 09:00 · 上海', { exact: true }), '唤醒规则列没有写成人话');
  assert.ok(!(await rule.innerText()).includes('0 9 1 1 *'), '唤醒规则列还露出 cron 原文');
});

test(acc.case('D-376', '运行历史的失败原因用任务页同一套文案，原始报错在悬停里'), { skip: !WEEKLY && '每周档' }, async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { token: me.token, body: { title: accName('proj') } });
  await api('POST', `/team/v1/projects/${project.id}/resources`, {
    token: me.token, body: { kind: 'awb', ref: { source: 'git', git_url: 'https://acc-unreachable.invalid/acc/broken.git' } },
  });
  const ap = await api('POST', `/team/v1/spaces/${space.id}/autopilots`, {
    token: me.token,
    body: { title: accName('ap'), description: 'acc：验收用例，什么都不用做。', assignee_type: 'employee',
      assignee_id: emp.id, execution_mode: 'create_issue', project_id: project.id },
  });
  cleanups.push(() => stopRuns(me.token, ap.id));
  await api('POST', `/team/v1/autopilots/${ap.id}/trigger`, { token: me.token });
  const failed = await until(async () => {
    const [row] = await api('GET', `/team/v1/autopilots/${ap.id}/runs`, { token: me.token });
    return row?.status === 'failed' && row;
  }, '仓库拉不下来，自动化运行却一直没有失败', 300_000);
  assert.equal(failed.failure_code, 'environment_prepare_failed', `失败分类不对：${failed.failure_code}`);

  await go(page, `#/team/${space.id}/autopilots/${ap.id}`);
  const history = page.getByRole('region', { name: '运行历史', exact: true });
  const reason = history.getByText(/^工作环境准备失败：多半是克隆仓库失败/);
  await seen(reason, '运行历史的原因没有用任务页的失败文案');
  assert.equal(await reason.getAttribute('title'), failed.failure_reason, '悬停里不是原始报错');
  assert.ok(!(await history.innerText()).includes('fatal:'), '运行历史还直接显示 git 原始报错');
});

// D-385 列表「上次运行」状态点、失败跳详情、详情「最近一次运行失败」与失败行展开；空空间页头按钮、执行者下拉同宽、模板两栏。
// D-386 失败行的「错误详情」与「重试」（每周档：要等真实的克隆失败）。

/** 元素是否整个落在视口里 */
const inView = (locator) => locator.evaluate((el) => {
  const r = el.getBoundingClientRect();
  return r.top >= 0 && r.top < window.innerHeight;
});

test(acc.case('D-385', '自动化列表「上次运行」带状态点，失败点进详情有「最近一次运行失败」、失败行可展开；空空间页头有新建按钮，执行者下拉同宽，模板两栏'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);

  await go(page, `#/team/${space.id}/autopilots`);
  await page.getByText('还没有自动化', { exact: true }).waitFor();
  await press(page.getByRole('button', { name: '新建自动化', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建自动化' });
  const assignee = dialog.getByRole('button', { name: '执行者', exact: true });
  await press(assignee);
  const picker = page.getByRole('listbox', { name: '执行者' }).locator('..');
  // 弹层浮入动画带缩放，没播完量到的宽度偏小；等动画结束再量
  await picker.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
  const pickerBox = await picker.boundingBox();
  const triggerBox = await assignee.boundingBox();
  assert.ok(Math.abs(pickerBox.width - triggerBox.width) <= 2, `执行者下拉 ${pickerBox.width}px，触发框 ${triggerBox.width}px`);
  await page.keyboard.press('Escape');
  await page.getByRole('listbox', { name: '执行者' }).waitFor({ state: 'detached' });
  await press(dialog.getByRole('radio', { name: '模板', exact: true }));
  const tops = new Set();
  for (const title of TEMPLATE_TITLES) {
    const box = await dialog.getByRole('button').filter({ hasText: title }).boundingBox();
    tops.add(Math.round(box.y));
  }
  assert.equal(tops.size, 3, `模板卡片没有排成两栏三行：${[...tops].join(',')}`);
  await press(dialog.getByRole('button', { name: '关闭', exact: true }));
  await dialog.waitFor({ state: 'detached' });

  const ap = await api('POST', `/team/v1/spaces/${space.id}/autopilots`, {
    token: me.token,
    body: { title: accName('ap'), description: 'acc：验收用例，什么都不用做。', assignee_type: 'employee',
      assignee_id: emp.id, execution_mode: 'run_only' },
  });
  cleanups.push(() => api('DELETE', `/team/v1/autopilots/${ap.id}`, { token: me.token }));
  const run = await api('POST', `/team/v1/autopilots/${ap.id}/trigger`, { token: me.token });
  cleanups.push(() => stopRuns(me.token, ap.id));
  await api('POST', `/team/v1/runs/${run.run_id}/cancel`, { token: me.token }).catch(() => {});
  await until(async () => (await api('GET', `/team/v1/autopilots/${ap.id}`, { token: me.token })).last_run_status === 'failed',
    '停掉运行后自动化的上次运行没有变成失败', 30_000);

  await go(page, `#/team/${space.id}/autopilots`);
  const row = page.getByRole('row').filter({ hasText: ap.title });
  await row.waitFor();
  await seen(row.locator('[data-avatar="employee"]'), '执行者列没有头像');
  const last = row.locator('[data-last-run="failed"]');
  await until(async () => /^失败 · /.test((await last.innerText()).trim()), '「上次运行」没有写「失败 · 时间」');
  const tip = await last.getAttribute('aria-description');
  assert.ok(/^[^\x00-\x7F]/.test(tip ?? ''), `「上次运行」悬停不是中文原因：${tip}`);
  await press(last);
  await until(async () => (await hash()).endsWith(`/autopilots/${ap.id}`), '点「上次运行」没有进到详情');
  const history = page.getByRole('region', { name: '运行历史', exact: true });
  await history.waitFor();
  await until(() => inView(history), '从列表点进来「运行历史」不在视野里');
  await seen(page.getByRole('heading', { level: 1 }).getByRole('button', { name: '最近一次运行失败' }), '标题行没有「最近一次运行失败」');

  const failedRow = history.locator('tr[data-run-status="failed"]').first();
  await press(failedRow.getByRole('cell').first());
  assert.equal(await failedRow.getAttribute('aria-expanded'), 'true', '点失败行没有展开');
  assert.equal(await failedRow.getByRole('button', { name: '重试' }).count(), 0, '仅运行的失败行不该有「重试」');
  const detail = (await history.locator('tr[data-run-status="failed"] + tr').first().innerText()).trim();
  assert.ok(/^[^\x00-\x7F]/.test(detail), `展开后没有先写中文原因：${detail}`);
});

test(acc.case('D-386', '失败行先给中文结论、原始报错收在「错误详情」，点「重试」后这一行先「运行中」、按重试结果再显示'), { skip: !WEEKLY && '每周档' }, async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { token: me.token, body: { title: accName('proj') } });
  await api('POST', `/team/v1/projects/${project.id}/resources`, {
    token: me.token, body: { kind: 'awb', ref: { source: 'git', git_url: 'https://acc-unreachable.invalid/acc/broken.git' } },
  });
  const ap = await api('POST', `/team/v1/spaces/${space.id}/autopilots`, {
    token: me.token,
    body: { title: accName('ap'), description: 'acc：验收用例，什么都不用做。', assignee_type: 'employee',
      assignee_id: emp.id, execution_mode: 'create_issue', project_id: project.id },
  });
  cleanups.push(() => api('DELETE', `/team/v1/autopilots/${ap.id}`, { token: me.token }));
  await api('POST', `/team/v1/autopilots/${ap.id}/trigger`, { token: me.token });
  const failed = await until(async () => {
    const [row] = await api('GET', `/team/v1/autopilots/${ap.id}/runs`, { token: me.token });
    return row?.status === 'failed' && row;
  }, '仓库拉不下来，自动化运行却一直没有失败', 300_000);
  cleanups.push(async () => { // 重试出来的运行也停掉
    for (const run of await api('GET', `/team/v1/issues/${failed.issue_id}/runs`, { token: me.token })) {
      if (['deferred', 'queued', 'dispatched', 'running', 'waiting_local_directory'].includes(run.status)) {
        await api('POST', `/team/v1/runs/${run.id}/cancel`, { token: me.token });
      }
    }
  });
  assert.ok(failed.retry_run_id, '失败的运行没有给出能重试的任务运行');

  await go(page, `#/team/${space.id}/autopilots`);
  const last = page.getByRole('row').filter({ hasText: ap.title }).locator('[data-last-run="failed"]');
  await last.waitFor();
  assert.match((await last.innerText()).trim(), /^失败 · /);
  assert.match(await last.getAttribute('aria-description'), /^工作环境准备失败：多半是克隆仓库失败/, '「上次运行」悬停不是任务页的失败文案');
  await press(last);
  await until(async () => (await hash()).endsWith(`/issues/${failed.issue_id}`), '点「上次运行」没有打开建出的任务');

  await go(page, `#/team/${space.id}/autopilots/${ap.id}`);
  const tag = page.getByRole('heading', { level: 1 }).getByRole('button', { name: '最近一次运行失败' });
  await press(tag);
  const history = page.getByRole('region', { name: '运行历史', exact: true });
  const failedRow = history.locator('tr[data-run-status="failed"]').first();
  await until(async () => (await failedRow.getAttribute('aria-expanded')) === 'true', '点「最近一次运行失败」没有展开失败的那一行');
  await seen(history.getByText('工作环境准备失败', { exact: true }), '展开后没有先写中文结论');
  assert.ok(!(await history.innerText()).includes(failed.failure_reason.slice(0, 40)), '没点「错误详情」就露出了原始报错');
  await press(history.getByRole('button', { name: '错误详情', exact: true }));
  await until(async () => (await history.innerText()).includes(failed.failure_reason.slice(0, 40)), '点「错误详情」没有露出原始报错');

  await press(failedRow.getByRole('button', { name: '重试' }));
  const runRow = history.locator('tr[data-run-status]').first();
  await until(async () => (await runRow.getAttribute('data-run-active')) === 'true' && (await runRow.innerText()).includes('运行中'),
    '点了「重试」这一行没有立即变成「运行中」', 2_000);
  // 仓库照样拉不下来，重试也会失败：这一行按重试结果回到「失败」，展开处还是中文结论
  await until(async () => (await runRow.getAttribute('data-run-active')) === null
    && (await runRow.getAttribute('data-run-status')) === 'failed', '重试又失败后这一行没有回到「失败」', 300_000);
  await seen(history.getByText('工作环境准备失败', { exact: true }), '重试又失败后这一行没有中文结论');
});

// D-394 窄窗口详情顶栏「编辑」只留图标、失败标签缩短、列表失败写在名称下、上次运行的应用内提示、删除确认文案；D-395 重试结果回到运行历史（每周档）；
// D-396 新建弹窗右栏小标题吸顶、「接下来」两列。

/** 建一条上次运行失败（立即运行后马上停掉）的「仅运行」自动化 */
async function failedRunOnly(token, space, emp, title) {
  const ap = await api('POST', `/team/v1/spaces/${space.id}/autopilots`, {
    token,
    body: { title, description: 'acc：验收用例，什么都不用做。', assignee_type: 'employee', assignee_id: emp.id,
      execution_mode: 'run_only' },
  });
  cleanups.push(() => api('DELETE', `/team/v1/autopilots/${ap.id}`, { token }));
  const run = await api('POST', `/team/v1/autopilots/${ap.id}/trigger`, { token });
  cleanups.push(() => stopRuns(token, ap.id));
  await api('POST', `/team/v1/runs/${run.run_id}/cancel`, { token }).catch(() => {});
  await until(async () => (await api('GET', `/team/v1/autopilots/${ap.id}`, { token })).last_run_status === 'failed',
    '停掉运行后自动化的上次运行没有变成失败', 30_000);
  return ap;
}

test(acc.case('D-394', '窄窗口详情顶栏「编辑」只留图标、失败标签写「失败 N 次」、「立即运行」带字，标题露出 12 个字，列表失败写在名称下，上次运行用应用内提示，删除确认说清去向'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const ap = await failedRunOnly(me.token, space, emp, `${accName('ap')}-窄窗口标题要看得清`);

  await go(page, `#/team/${space.id}/autopilots`);
  const row = page.getByRole('row').filter({ hasText: ap.title });
  await withViewport(900, 800, async () => {
    await until(async () => (await row.getByRole('cell').count()) === 3, '窄视口列表没有收成三列');
    const last = row.getByRole('cell').first().locator('[data-last-run="failed"]');
    await until(async () => /^失败 · \d{1,2}月\d{1,2}日 \d{2}:\d{2}$/.test((await last.innerText()).trim()),
      '窄视口名称下没有写「失败 · 时间」');
    await press(row.getByRole('cell').last());
    await until(async () => (await hash()).endsWith(`/autopilots/${ap.id}`), '点这一行没有进到详情');

    const h1 = page.getByRole('heading', { level: 1 });
    const edit = page.getByRole('button', { name: '编辑', exact: true });
    await edit.waitFor();
    assert.equal((await edit.innerText()).trim(), '', `窄窗口「编辑」还带文字：${await edit.innerText()}`);
    const runNow = page.getByRole('button', { name: '立即运行', exact: true });
    assert.equal((await runNow.innerText()).trim(), '立即运行', `窄窗口「立即运行」没有文字：${await runNow.innerText()}`);
    const failedTag = h1.getByRole('button', { name: '最近一次运行失败', exact: true });
    assert.equal((await failedTag.innerText()).trim(), '失败 1 次', `窄窗口失败标签不是「失败 1 次」：${await failedTag.innerText()}`);
    const title = h1.getByText(ap.title, { exact: true });
    const fits = await title.evaluate((el) => {
      const range = document.createRange();
      range.setStart(el.firstChild, 0);
      range.setEnd(el.firstChild, 12);
      return range.getBoundingClientRect().width <= el.getBoundingClientRect().width + 1;
    });
    assert.ok(fits, '窄窗口标题露不出前 12 个字');

    const history = page.getByRole('region', { name: '运行历史', exact: true });
    const failedRow = history.locator('tr[data-run-status="failed"]').first();
    await failedRow.waitFor();
    assert.ok(!(await failedRow.innerText()).includes('运行被停止'), '窄窗口运行历史这一行直接写了原因');
    await press(failedRow.getByRole('cell').first());
    await seen(history.getByText('运行被停止').first(), '窄窗口点开这一行没有原因');
  });

  await withViewport(1400, 900, async () => {
    await go(page, `#/team/${space.id}/autopilots`);
    const last = row.locator('[data-last-run="failed"]');
    await last.waitFor();
    assert.equal(await last.getAttribute('title'), null, '「上次运行」还用系统 title');
    await last.hover();
    await seen(page.getByRole('tooltip').filter({ hasText: '运行被停止' }).first(), '「上次运行」悬停 1.5 秒内没有应用内提示', 1_500);

    await go(page, `#/team/${space.id}/autopilots/${ap.id}`);
    await press(page.getByRole('button', { name: '删除自动化', exact: true }));
    const confirm = page.getByRole('alertdialog');
    await confirm.waitFor();
    const text = await confirm.innerText();
    assert.ok(text.includes('会从自动化列表里移除') && !text.includes('运行历史会保留'), `删除确认文案不对：${text}`);
    await press(confirm.getByRole('button', { name: '取消', exact: true }));
    await confirm.waitFor({ state: 'detached' });
  });
});

test(acc.case('D-395', '点「重试」这一行立即「运行中」，重试又失败后 toast 写明克隆仓库失败、标「连续 2 次运行失败」、列出各次尝试，时间跟着重试走'), { skip: !WEEKLY && '每周档' }, async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { token: me.token, body: { title: accName('proj') } });
  await api('POST', `/team/v1/projects/${project.id}/resources`, {
    token: me.token, body: { kind: 'awb', ref: { source: 'git', git_url: 'https://acc-unreachable.invalid/acc/broken.git' } },
  });
  const ap = await api('POST', `/team/v1/spaces/${space.id}/autopilots`, {
    token: me.token,
    body: { title: accName('ap'), description: 'acc：验收用例，什么都不用做。', assignee_type: 'employee',
      assignee_id: emp.id, execution_mode: 'create_issue', project_id: project.id },
  });
  cleanups.push(() => api('DELETE', `/team/v1/autopilots/${ap.id}`, { token: me.token }));
  await api('POST', `/team/v1/autopilots/${ap.id}/trigger`, { token: me.token });
  const failed = await until(async () => {
    const [row] = await api('GET', `/team/v1/autopilots/${ap.id}/runs`, { token: me.token });
    return row?.status === 'failed' && row;
  }, '仓库拉不下来，自动化运行却一直没有失败', 300_000);
  cleanups.push(async () => { // 重试出来的运行也停掉
    for (const run of await api('GET', `/team/v1/issues/${failed.issue_id}/runs`, { token: me.token })) {
      if (['deferred', 'queued', 'dispatched', 'running', 'waiting_local_directory'].includes(run.status)) {
        await api('POST', `/team/v1/runs/${run.id}/cancel`, { token: me.token });
      }
    }
  });

  await go(page, `#/team/${space.id}/autopilots/${ap.id}`);
  const h1 = page.getByRole('heading', { level: 1 });
  const tag = h1.getByRole('button', { name: '最近一次运行失败', exact: true });
  await tag.waitFor();
  const history = page.getByRole('region', { name: '运行历史', exact: true });
  const runRow = history.locator('tr[data-run-status]').first();
  const toastSeen = page.getByText(/^重试又失败了：工作环境准备失败（克隆仓库失败）/).first()
    .waitFor({ timeout: 300_000 }).then(() => true, () => false);
  await press(runRow.getByRole('button', { name: '重试', exact: true }));
  await until(async () => (await runRow.getAttribute('data-run-active')) === 'true' && (await runRow.innerText()).includes('运行中'),
    '点了「重试」这一行没有立即变成「运行中」', 2_000);
  assert.ok(await runRow.getByRole('button', { name: '运行中…', exact: true }).isDisabled(), '「运行中…」还能点');
  assert.equal(await tag.count(), 0, '重试中标题行还挂着「最近一次运行失败」');

  assert.ok(await toastSeen, '重试又失败了没有 toast「重试又失败了：工作环境准备失败（克隆仓库失败）」');
  await until(async () => (await runRow.getAttribute('data-run-active')) === null
    && (await runRow.getAttribute('data-run-status')) === 'failed', '重试失败后这一行没有回到「失败」', 30_000);
  await seen(h1.getByRole('button', { name: '连续 2 次运行失败', exact: true }), '标题行没有写「连续 2 次运行失败」');
  await press(runRow.getByRole('cell').first());
  const items = history.getByRole('list', { name: '各次尝试', exact: true }).getByRole('listitem');
  await until(async () => (await items.count()) === 2, '展开后没有列出两次尝试');
  const second = (await items.nth(1).innerText()).trim();
  assert.ok(second.startsWith('尝试 2 / 2') && second.includes('失败') && second.includes('工作环境准备失败'), `第二次尝试写的是：${second}`);

  const [row] = await api('GET', `/team/v1/autopilots/${ap.id}/runs`, { token: me.token });
  assert.equal(row.attempts.length, 2, '服务端没有记下两次尝试');
  assert.ok(row.last_attempt_at === row.attempts[1].at && row.last_attempt_at > row.triggered_at, '运行历史的时间没有换成重试的时间');
  const view = await api('GET', `/team/v1/autopilots/${ap.id}`, { token: me.token });
  assert.equal(view.last_run_at, row.last_attempt_at, '列表「上次运行」不是重试那次的时间');
});

test(acc.case('D-396', '新建自动化弹窗右栏有「触发器 / 时间表 / 预览」小标题，滚动时小标题吸顶，「接下来」两列'), async () => {
  const me = await login(USER, PASSWORD);
  const { space } = await spaceWithEmployee(me.token);
  await go(page, `#/team/${space.id}/autopilots`);
  await page.getByText('还没有自动化', { exact: true }).waitFor();
  await press(page.getByRole('button', { name: '新建自动化', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建自动化' });
  const aside = dialog.locator('aside');
  for (const title of ['触发器', '时间表']) {
    await seen(aside.locator('[data-sticky-label]').filter({ hasText: title }), `右栏缺少「${title}」小标题`);
  }
  await seen(aside.getByText('预览', { exact: true }), '右栏缺少「预览」小标题');
  const upcoming = dialog.getByLabel('接下来', { exact: true }).getByRole('listitem');
  await until(async () => (await upcoming.count()) === 3, '「接下来」没有列出 3 个时间');

  await aside.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await page.waitForTimeout(300);
  const topIsLabel = await aside.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return Boolean(document.elementFromPoint(r.left + r.width / 2, r.top + 4)?.closest('[data-sticky-label]'));
  });
  assert.ok(topIsLabel, '右栏滚到底后栏顶贴着的不是小标题');

  for (const item of await upcoming.all()) {
    const parts = await item.evaluate((el) => [...el.children].map((c) => ({
      text: c.textContent.trim(), top: Math.round(c.getBoundingClientRect().top), size: getComputedStyle(c).fontSize,
    })));
    assert.equal(parts.length, 2, `「接下来」这一行不是两列：${JSON.stringify(parts)}`);
    assert.ok(/\d/.test(parts[0].text) && /后$/.test(parts[1].text), `「接下来」两列不对：${JSON.stringify(parts)}`);
    assert.ok(!/(^|\D)0 小时/.test(parts[1].text), `相对时间还写「0 小时」：${parts[1].text}`);
    assert.equal(parts[0].top, parts[1].top, '日期和相对时间不在同一行');
    assert.equal(parts[0].size, parts[1].size, '日期和相对时间字号不一样');
  }
  await press(dialog.getByRole('button', { name: '关闭', exact: true }));
  await dialog.waitFor({ state: 'detached' });
});

// D-398 克隆失败的修复入口「去项目改仓库地址」（结论卡和重试又失败的提示，每周档）；D-399 属性里的执行者 / 关联项目可点、
// 没关联写「未关联」；D-400 新建弹窗填了内容点「取消」/ × 先确认。

test(acc.case('D-398', '克隆失败的结论卡和重试又失败的提示带「去项目改仓库地址」，点了进到关联项目'), { skip: !WEEKLY && '每周档' }, async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { token: me.token, body: { title: accName('proj') } });
  await api('POST', `/team/v1/projects/${project.id}/resources`, {
    token: me.token, body: { kind: 'awb', ref: { source: 'git', git_url: 'https://acc-unreachable.invalid/acc/broken.git' } },
  });
  const ap = await api('POST', `/team/v1/spaces/${space.id}/autopilots`, {
    token: me.token,
    body: { title: accName('ap'), description: 'acc：验收用例，什么都不用做。', assignee_type: 'employee',
      assignee_id: emp.id, execution_mode: 'create_issue', project_id: project.id },
  });
  cleanups.push(() => api('DELETE', `/team/v1/autopilots/${ap.id}`, { token: me.token }));
  await api('POST', `/team/v1/autopilots/${ap.id}/trigger`, { token: me.token });
  const failed = await until(async () => {
    const [row] = await api('GET', `/team/v1/autopilots/${ap.id}/runs`, { token: me.token });
    return row?.status === 'failed' && row;
  }, '仓库拉不下来，自动化运行却一直没有失败', 300_000);
  cleanups.push(async () => { // 重试出来的运行也停掉
    for (const run of await api('GET', `/team/v1/issues/${failed.issue_id}/runs`, { token: me.token })) {
      if (['deferred', 'queued', 'dispatched', 'running', 'waiting_local_directory'].includes(run.status)) {
        await api('POST', `/team/v1/runs/${run.id}/cancel`, { token: me.token });
      }
    }
  });
  const projectHash = `/team/${space.id}/projects/${project.id}?fix=repo`;

  await go(page, `#/team/${space.id}/autopilots/${ap.id}`);
  const history = page.getByRole('region', { name: '运行历史', exact: true });
  const runRow = history.locator('tr[data-run-status="failed"]').first();
  await press(runRow.getByRole('cell').first());
  const detail = history.locator('tr[data-run-status] + tr').first();
  const fix = detail.getByRole('button', { name: '去项目改仓库地址', exact: true });
  await fix.waitFor();
  const [fixBox, rawBox] = await Promise.all([fix.boundingBox(),
    detail.getByRole('button', { name: /错误详情/ }).boundingBox()]);
  assert.ok(fixBox && rawBox && fixBox.x < rawBox.x, '「去项目改仓库地址」不在「错误详情」左边');
  await press(fix);
  await until(async () => (await hash()).endsWith(projectHash), '点「去项目改仓库地址」没有进到关联项目');

  await go(page, `#/team/${space.id}/autopilots/${ap.id}`);
  const toastSeen = page.getByRole('alert').filter({ hasText: /^重试又失败了：工作环境准备失败/ }).first();
  await press(history.locator('tr[data-run-status]').first().getByRole('button', { name: '重试', exact: true }));
  await toastSeen.waitFor({ timeout: 300_000 });
  await press(toastSeen.getByRole('button', { name: '去项目改仓库地址', exact: true }));
  await until(async () => (await hash()).endsWith(projectHash), '点提示上的「去项目改仓库地址」没有进到关联项目');
});

test(acc.case('D-399', '属性里执行者和关联项目可点，没关联写「未关联」'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const ap = await api('POST', `/team/v1/spaces/${space.id}/autopilots`, {
    token: me.token,
    body: { title: accName('ap'), description: 'acc：验收用例，什么都不用做。', assignee_type: 'employee',
      assignee_id: emp.id, execution_mode: 'run_only' },
  });
  cleanups.push(() => api('DELETE', `/team/v1/autopilots/${ap.id}`, { token: me.token }));

  await go(page, `#/team/${space.id}/autopilots/${ap.id}`);
  const props = page.getByRole('region', { name: '属性', exact: true });
  await seen(props.getByText('未关联', { exact: true }), '没关联项目时没写「未关联」');
  assert.equal(await props.getByText('不关联项目', { exact: true }).count(), 0, '属性里还写着下拉框的「不关联项目」');
  await press(props.getByRole('button', { name: emp.name }));
  await until(async () => (await hash()).endsWith(`/team/${space.id}/employees/${emp.id}`), '点执行者没有进到数字员工详情');

  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { token: me.token, body: { title: accName('proj') } });
  await api('PATCH', `/team/v1/autopilots/${ap.id}`, { token: me.token, body: { project_id: project.id } });
  await go(page, `#/team/${space.id}/autopilots/${ap.id}`);
  await press(props.getByRole('button', { name: project.title, exact: true }));
  await until(async () => (await hash()).endsWith(`/team/${space.id}/projects/${project.id}`), '点关联项目没有进到项目详情');
});

test(acc.case('D-400', '新建自动化弹窗填了名称后点「取消」/ × 先确认，空表单直接关'), async () => {
  const me = await login(USER, PASSWORD);
  const { space } = await spaceWithEmployee(me.token);
  await go(page, `#/team/${space.id}/autopilots`);
  await page.getByText('还没有自动化', { exact: true }).waitFor();
  const dialog = page.getByRole('dialog', { name: '新建自动化' });
  const discard = page.getByRole('alertdialog').filter({ hasText: '放弃这条自动化？' });

  await press(page.getByRole('button', { name: '新建自动化', exact: true }));
  await press(dialog.getByRole('button', { name: '取消', exact: true }));
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await discard.count(), 0, '什么都没填点「取消」也问了');

  await press(page.getByRole('button', { name: '新建自动化', exact: true }));
  await dialog.getByLabel('名称', { exact: true }).fill('acc-放弃确认');
  await press(dialog.getByRole('button', { name: '取消', exact: true }));
  await discard.waitFor();
  await press(discard.getByRole('button', { name: '继续编辑', exact: true }));
  await discard.waitFor({ state: 'detached' });
  assert.equal(await dialog.getByLabel('名称', { exact: true }).inputValue(), 'acc-放弃确认', '回到弹窗后名称没了');

  await press(dialog.getByRole('button', { name: '关闭', exact: true }));
  await discard.waitFor();
  await press(discard.getByRole('button', { name: '放弃', exact: true }));
  await dialog.waitFor({ state: 'detached' });
});

test(acc.case('D-754', '点 Webhook 投递看详情：签名结果、收到次数、原始 Body、保留的请求头、响应 Body；弹窗里重放，运行历史能展开看事件内容'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const ap = await api('POST', `/team/v1/spaces/${space.id}/autopilots`, {
    token: me.token,
    body: { title: accName('ap'), description: 'acc：验收用例，什么都不用做。', assignee_type: 'employee',
      assignee_id: emp.id, execution_mode: 'run_only' },
  });
  cleanups.push(async () => {
    await stopRuns(me.token, ap.id);
    await api('DELETE', `/team/v1/autopilots/${ap.id}`, { token: me.token });
  });
  const secret = 'acc-signing-secret-0754';
  const trig = await api('POST', `/team/v1/autopilots/${ap.id}/triggers`, { token: me.token, body: { kind: 'webhook', signing_secret: secret } });
  // 暂停时进来的投递只记下、不起运行
  await api('PATCH', `/team/v1/autopilots/${ap.id}`, { token: me.token, body: { status: 'paused' } });
  const raw = JSON.stringify({ event: 'acc.ping', eventPayload: { acc_marker: 754 } });
  const headers = {
    'Content-Type': 'application/json', 'Idempotency-Key': accName('idem'), 'User-Agent': 'acc-agent/1.0',
    'X-Hub-Signature-256': `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`,
    'X-Acc-Secret': 'acc-should-not-be-kept',
  };
  for (const expected of ['ignored', 'duplicate']) {
    const res = await fetch(`${CP_URL}${trig.webhook_path}`, { method: 'POST', headers, body: raw });
    const json = await res.json();
    assert.equal(json.status, expected, `投递结果不对：${JSON.stringify(json)}`);
  }
  await api('PATCH', `/team/v1/autopilots/${ap.id}`, { token: me.token, body: { status: 'active' } });

  await go(page, `#/team/${space.id}/autopilots/${ap.id}`);
  const deliveries = page.getByRole('region', { name: 'Webhook 投递', exact: true });
  const row = deliveries.getByRole('button', { name: /^查看投递详情 acc\.ping/ });
  await seen(row.getByText('2 次尝试', { exact: true }), '投递行上没有「2 次尝试」');
  await press(row);
  const dialog = page.getByRole('dialog', { name: '投递详情' });
  await seen(dialog.getByText('签名通过', { exact: true }), '投递详情没写「签名通过」');
  const body = dialog.getByRole('region', { name: '原始 Body' });
  await body.waitFor();
  assert.ok((await body.innerText()).includes('"acc_marker":754'), '原始 Body 不是发出去的内容');
  const kept = await dialog.getByRole('region', { name: '保留的请求头' }).innerText();
  assert.ok(kept.includes('acc-agent/1.0') && kept.includes('x-hub-signature-256-present'), `保留的请求头不对：${kept}`);
  assert.ok(!kept.includes('acc-should-not-be-kept') && !kept.includes('sha256='), `保留的请求头里有不该存的：${kept}`);
  assert.ok((await dialog.getByRole('region', { name: '响应 Body' }).innerText()).includes('autopilot_paused'), '响应 Body 不是当时的回复');

  await press(dialog.getByRole('button', { name: '重放', exact: true }));
  await dialog.waitFor({ state: 'detached' });
  const history = page.getByRole('region', { name: '运行历史', exact: true });
  await until(async () => (await history.getByText('Webhook', { exact: true }).count()) === 1, '重放后运行历史没出现来源 Webhook 的运行');
  await stopRuns(me.token, ap.id);
  await press(history.getByText('Webhook', { exact: true }));
  await press(history.getByRole('button', { name: /Webhook 事件：/ }));
  await seen(history.getByText(/"acc_marker": 754/), '运行历史展开后看不到 Webhook 事件内容');
});

async function plainAutopilot(token, space, emp, over = {}) {
  const ap = await api('POST', `/team/v1/spaces/${space.id}/autopilots`, {
    token,
    body: { title: accName('ap'), description: 'acc：验收用例，什么都不用做。', assignee_type: 'employee', assignee_id: emp.id,
      execution_mode: 'run_only', ...over },
  });
  cleanups.push(() => api('DELETE', `/team/v1/autopilots/${ap.id}`, { token }).catch(() => {}));
  return ap;
}

const statusOf = async (token, id) => (await api('GET', `/team/v1/autopilots/${id}`, { token })).status;

test(acc.case('D-1340', '自动化列表行悬停「⋯」菜单：暂停 / 恢复 / 删除（先确认），右键同一份菜单且不进详情'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const a = await plainAutopilot(me.token, space, emp);
  const b = await plainAutopilot(me.token, space, emp);
  await go(page, `#/team/${space.id}/autopilots`);
  const rowA = page.getByRole('row').filter({ hasText: a.title });
  const rowB = page.getByRole('row').filter({ hasText: b.title });
  await rowA.waitFor();

  await press(rowA.getByRole('button', { name: `「${a.title}」的操作`, exact: true }));
  await press(page.getByRole('menuitem', { name: '暂停', exact: true }));
  await until(async () => (await statusOf(me.token, a.id)) === 'paused', '菜单里点「暂停」后服务端没有暂停');
  await press(rowA.getByRole('button', { name: `「${a.title}」的操作`, exact: true }));
  await press(page.getByRole('menuitem', { name: '恢复', exact: true }));
  await until(async () => (await statusOf(me.token, a.id)) === 'active', '菜单里点「恢复」后服务端没有启用');
  assert.ok((await hash()).endsWith(`/team/${space.id}/autopilots`), '点菜单把这一行打开了');

  await rowB.click({ button: 'right' });
  const items = await page.getByRole('menuitem').allInnerTexts();
  assert.deepEqual(items.map((x) => x.trim()), ['暂停', '删除'], `右键菜单不是「暂停 / 删除」：${items}`);
  assert.ok((await hash()).endsWith(`/team/${space.id}/autopilots`), '右键进了详情');
  await press(page.getByRole('menuitem', { name: '删除', exact: true }));
  const confirm = page.getByRole('alertdialog');
  await confirm.waitFor();
  assert.equal((await api('GET', `/team/v1/autopilots/${b.id}`, { token: me.token })).status, 'active', '确认前就删了');
  await press(confirm.getByRole('button', { name: '删除', exact: true }));
  await rowB.waitFor({ state: 'detached' });
  assert.equal(await statusOf(me.token, b.id), 'archived', '删除后服务端不是 archived');
});

test(acc.case('D-1341', '仅运行的自动化运行记录有「查看执行日志」，运行中也能打开，点它不展开这一行'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const ap = await plainAutopilot(me.token, space, emp);
  cleanups.push(() => stopRuns(me.token, ap.id));
  await api('POST', `/team/v1/autopilots/${ap.id}/trigger`, { token: me.token });

  await go(page, `#/team/${space.id}/autopilots/${ap.id}`);
  const history = page.getByRole('region', { name: '运行历史', exact: true });
  const row = history.locator('tr[data-run-status]').first();
  await row.waitFor();
  await press(row.getByRole('button', { name: '查看执行日志', exact: true }));
  const dialog = page.getByRole('dialog').filter({ hasText: emp.name });
  await seen(dialog, '点「查看执行日志」没有打开这名数字员工的执行记录弹窗');
  assert.notEqual(await row.getAttribute('aria-expanded'), 'true', '点「查看执行日志」顺带展开了这一行');
  await press(dialog.getByRole('button', { name: '关闭', exact: true }));
  await dialog.waitFor({ state: 'detached' });
  await stopRuns(me.token, ap.id);
});

test(acc.case('D-1342', '运行历史里「已跳过」的运行折叠成最下面一行，点开逐条列出原因'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const ap = await plainAutopilot(me.token, space, emp, {
    execution_mode: 'create_issue', issue_title_template: `${accName('日报')} {{date}}`,
  });
  cleanups.push(() => stopRuns(me.token, ap.id));
  await api('POST', `/team/v1/autopilots/${ap.id}/trigger`, { token: me.token });
  // 60 秒内同一标题的任务还没完成：再点两次都记为 skipped（recent duplicate）
  for (let i = 0; i < 2; i += 1) {
    const run = await api('POST', `/team/v1/autopilots/${ap.id}/trigger`, { token: me.token });
    assert.equal(run.status, 'skipped', `第 ${i + 2} 次立即运行没有被跳过：${JSON.stringify(run)}`);
  }
  await stopRuns(me.token, ap.id);

  await go(page, `#/team/${space.id}/autopilots/${ap.id}`);
  const history = page.getByRole('region', { name: '运行历史', exact: true });
  const group = history.getByRole('button', { name: /已跳过/ });
  await seen(group, '运行历史里没有「已跳过」这一组');
  assert.ok((await group.innerText()).includes('2 条跳过的运行'), `折叠行没写「2 条跳过的运行」：${await group.innerText()}`);
  assert.equal(await history.locator('tr[data-run-status="skipped"]').count(), 0, '跳过的运行没有折叠起来');
  const rows = history.locator('tbody tr');
  assert.ok((await rows.last().innerText()).includes('已跳过'), '「已跳过」不在运行历史最下面');
  await press(group);
  await until(async () => (await history.locator('tr[data-run-status="skipped"]').count()) === 2, '点开「已跳过」后没有逐条列出 2 条');
  assert.ok((await history.innerText()).includes('最近已有一次运行覆盖了本次'), '展开的跳过运行没写中文原因');
});

test(acc.case('D-1540', '点「立即运行」被跳过时弹黄色提醒写中文原因，不弹绿色「已触发」'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const ap = await plainAutopilot(me.token, space, emp, {
    execution_mode: 'create_issue', issue_title_template: `${accName('日报')} {{date}}`,
  });
  cleanups.push(() => stopRuns(me.token, ap.id));
  await api('POST', `/team/v1/autopilots/${ap.id}/trigger`, { token: me.token });
  await go(page, `#/team/${space.id}/autopilots/${ap.id}`);
  await press(page.getByRole('button', { name: '立即运行', exact: true }));
  const toast = page.getByRole('status').filter({ hasText: '未触发——最近已有一次运行覆盖了本次' });
  await seen(toast, '被跳过的立即运行没有弹中文原因的提醒');
  const color = await toast.locator('svg').first().evaluate((el) => getComputedStyle(el).color);
  assert.equal(color, 'rgb(243, 161, 21)', `提醒图标不是黄色：${color}`);
  assert.equal(await page.getByText('已触发', { exact: false }).count(), 0, '被跳过还弹了「已触发」');
  assert.ok(!(await page.locator('body').innerText()).includes('recent duplicate'), '页面上露出了英文原因');
  await stopRuns(me.token, ap.id);
});

test(acc.case('D-1541', '定时规则选「间隔」可再设「仅在 9 点至 18 点之间」，预览写人话、cron 是 0 9-18/2 * * *'), async () => {
  const me = await login(USER, PASSWORD);
  const { space } = await spaceWithEmployee(me.token);
  await go(page, `#/team/${space.id}/autopilots`);
  await page.getByText('还没有自动化', { exact: true }).waitFor();
  await press(page.getByRole('button', { name: '新建自动化', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建自动化' });
  await press(dialog.getByRole('radio', { name: '间隔', exact: true }));
  const win = dialog.getByRole('group', { name: '时间窗口', exact: true });
  await seen(win, '选了「间隔」没有出现时间窗口');
  assert.equal(await win.getByRole('textbox', { name: '窗口开始（时）', exact: true }).inputValue(), '0', '默认窗口开始不是 0 点');
  assert.equal(await win.getByRole('textbox', { name: '窗口结束（时）', exact: true }).inputValue(), '23', '默认窗口结束不是 23 点（全天）');
  await dialog.getByRole('textbox', { name: '间隔', exact: true }).fill('2');
  await win.getByRole('textbox', { name: '窗口开始（时）', exact: true }).fill('9');
  await win.getByRole('textbox', { name: '窗口结束（时）', exact: true }).fill('18');
  await dialog.getByText('每 2 小时，09:00–18:00', { exact: true }).waitFor();
  await seen(dialog.getByRole('button', { name: '编辑 cron', exact: true }).getByText('0 9-18/2 * * *'), '预览里的 cron 不是 0 9-18/2 * * *');
  const upcoming = dialog.getByLabel('接下来', { exact: true }).getByRole('listitem');
  await until(async () => (await upcoming.count()) === 3, '「接下来」没有列出 3 个时间');
  await press(dialog.getByRole('button', { name: '关闭', exact: true }));
  await dialog.waitFor({ state: 'detached' });
});

test(acc.case('D-1542', '时间表数字框按 ↑ ↓ 步进、到边界绕回，输入超范围的数失焦夹回边界；时间框 ↑ ↓ 加减一分钟'), async () => {
  const me = await login(USER, PASSWORD);
  const { space } = await spaceWithEmployee(me.token);
  await go(page, `#/team/${space.id}/autopilots`);
  await page.getByText('还没有自动化', { exact: true }).waitFor();
  await press(page.getByRole('button', { name: '新建自动化', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建自动化' });
  const time = dialog.getByLabel('时间', { exact: true });
  await time.fill('23:59');
  await time.press('ArrowUp');
  assert.equal(await time.inputValue(), '00:00', '23:59 按 ↑ 没有跨天绕回 00:00');
  await time.press('ArrowDown');
  assert.equal(await time.inputValue(), '23:59', '00:00 按 ↓ 没有回到 23:59');

  await press(dialog.getByRole('radio', { name: '间隔', exact: true }));
  const interval = dialog.getByRole('textbox', { name: '间隔', exact: true });
  const step = async (box, key, want, label) => {
    await box.press(key);
    assert.equal(await box.inputValue(), want, label);
  };
  await box_fill(interval, '5');
  await step(interval, 'ArrowUp', '6', '间隔 5 按 ↑ 不是 6');
  await box_fill(interval, '23');
  await step(interval, 'ArrowUp', '1', '间隔 23 按 ↑ 没有绕回 1');
  await step(interval, 'ArrowDown', '23', '间隔 1 按 ↓ 没有绕回 23');
  await interval.fill('99');
  await interval.blur();
  assert.equal(await interval.inputValue(), '23', '输入 99 失焦后没有夹回上限 23');
  const minute = dialog.getByRole('textbox', { name: '分钟', exact: true });
  await step(minute, 'ArrowDown', '59', '第 0 分按 ↓ 没有绕回 59');
  await press(dialog.getByRole('button', { name: '关闭', exact: true }));
  await dialog.waitFor({ state: 'detached' });
});

async function box_fill(box, value) {
  await box.fill(value);
  await page.waitForTimeout(100);
}

test(acc.case('D-1543', '编辑自动化弹窗右栏有时间表：恰好一条就地改并随「保存」一起生效；有两条时写明去详情页逐条编辑'), async () => {
  const me = await login(USER, PASSWORD);
  const { space, emp } = await spaceWithEmployee(me.token);
  const ap = await plainAutopilot(me.token, space, emp, {
    triggers: [{ kind: 'schedule', cron_expression: '0 9 * * *', timezone: 'Asia/Shanghai' }],
  });
  await go(page, `#/team/${space.id}/autopilots/${ap.id}`);
  await press(page.getByRole('button', { name: '编辑', exact: true }));
  const dialog = page.getByRole('dialog', { name: '编辑自动化' });
  await seen(dialog.getByRole('button', { name: '编辑 cron', exact: true }).getByText('0 9 * * *'), '编辑弹窗右栏没有显示当前时间表 0 9 * * *');
  await dialog.getByLabel('时间', { exact: true }).fill('18:30');
  await seen(dialog.getByRole('button', { name: '编辑 cron', exact: true }).getByText('30 18 * * *'), '改时间后预览的 cron 没变');
  await press(dialog.getByRole('button', { name: '保存', exact: true }));
  await dialog.waitFor({ state: 'detached' });
  await until(async () => {
    const saved = await api('GET', `/team/v1/autopilots/${ap.id}`, { token: me.token });
    return saved.triggers.length === 1 && saved.triggers[0].cron_expression === '30 18 * * *';
  }, '保存后时间表没有变成 30 18 * * *');
  await page.getByRole('region', { name: '触发器' }).getByText(/18:30/).first().waitFor();

  // 再加一条时间表：弹窗里不再能改，说明去详情页逐条编辑
  await api('POST', `/team/v1/autopilots/${ap.id}/triggers`, { token: me.token, body: { kind: 'schedule', cron_expression: '0 10 * * *', timezone: 'Asia/Shanghai' } });
  await go(page, `#/team/${space.id}/autopilots/${ap.id}`);
  await press(page.getByRole('button', { name: '编辑', exact: true }));
  const two = page.getByRole('dialog', { name: '编辑自动化' });
  await seen(two.getByText('该自动化有 2 条时间表。关闭此弹窗，在下方「触发器」中逐条编辑。'), '两条时间表时没有提示去详情页编辑');
  assert.equal(await two.getByLabel('时间', { exact: true }).count(), 0, '两条时间表时弹窗里还能改时间');
  await press(two.getByRole('button', { name: '关闭', exact: true }));
  await two.waitFor({ state: 'detached' });
});


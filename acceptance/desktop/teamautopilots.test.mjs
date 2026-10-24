// Team · 自动化：D-234 从模板建自动化（时间表预览、列表行、页签）；D-235 详情页的 Webhook、立即运行、暂停、协作者、删除。
// 团队空间、数字员工、临时号经控制面对外接口准备；自动化触发出来的运行立刻经接口停掉，收尾删空间、删 AI 账号和临时号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, test, USER } from './desktop.mjs';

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
    token, body: { name: accName('emp'), engine: 'claude', access: 'space' },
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
  assert.ok(await page.getByRole('radio', { name: '自动化', exact: true }).isVisible(), '缺少「自动化」页签');
  assert.ok(await page.getByRole('radio', { name: '唤醒', exact: true }).isVisible(), '缺少「唤醒」页签');

  await press(page.getByText('每日新闻摘要', { exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建自动化' });
  assert.equal(await dialog.getByLabel('名称', { exact: true }).inputValue(), '每日新闻摘要');
  assert.ok((await dialog.getByLabel('Runbook', { exact: true }).inputValue()).length > 20, 'Runbook 没有预填');
  await dialog.getByLabel('执行者', { exact: true }).selectOption({ label: emp.name });
  await press(dialog.getByRole('radio', { name: '仅运行', exact: true }));
  await dialog.getByLabel('重复', { exact: true }).selectOption({ label: '每天' });
  await dialog.getByLabel('时间', { exact: true }).fill('09:00');
  const upcoming = dialog.getByLabel('接下来', { exact: true }).getByRole('listitem');
  await until(async () => (await upcoming.count()) === 5, '「接下来」没有列出 5 个时间');
  await press(dialog.getByRole('button', { name: '创建自动化', exact: true }));
  await until(async () => /\/autopilots\/[^/]+$/.test(await hash()), '建好后没有进入详情');
  const autopilotId = (await hash()).split('/').pop();
  cleanups.push(() => api('DELETE', `/team/v1/autopilots/${autopilotId}`, { token: me.token }));

  const triggers = page.getByRole('region', { name: '触发器' });
  await triggers.getByText('0 9 * * *').waitFor();
  assert.ok(await triggers.getByText(/^下次：/).isVisible(), '触发器没有显示下次运行时间');

  await go(page, `#/team/${space.id}/autopilots`);
  const row = page.getByRole('row').filter({ hasText: '每日新闻摘要' });
  await row.waitFor();
  for (const text of [emp.name, '仅运行', '启用', '时间表']) {
    assert.ok(await row.getByText(text, { exact: true }).first().isVisible(), `列表行缺少「${text}」`);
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
  const url = page.getByRole('button', { name: 'Webhook URL', exact: true });
  await until(async () => (await url.textContent()).includes('/team/hooks/autopilots/awt_••••'), 'URL 没有默认遮挡');
  await press(page.getByRole('button', { name: '显示 URL', exact: true }));
  const full = await url.textContent();
  assert.ok(full.startsWith(`${CP_URL}/team/hooks/autopilots/awt_`) && !full.includes('••••'), `完整地址不对: ${full}`);

  await press(page.getByRole('button', { name: '立即运行', exact: true }));
  const history = page.getByRole('region', { name: '运行历史' });
  await history.getByText('手动', { exact: true }).waitFor();
  await stopRuns(me.token, ap.id);

  await press(page.getByRole('button', { name: '暂停', exact: true }));
  await page.getByRole('heading', { level: 1 }).getByText('已暂停', { exact: true }).waitFor();
  assert.ok(await page.getByRole('button', { name: '立即运行', exact: true }).isDisabled(), '暂停后「立即运行」还能点');

  const access = page.getByRole('region', { name: '协作者' });
  await access.getByLabel('添加成员', { exact: true }).selectOption({ label: username });
  await press(access.getByRole('button', { name: '添加成员', exact: true }));
  await access.getByText(username, { exact: true }).waitFor();

  await press(page.getByRole('button', { name: '删除自动化', exact: true }));
  await press(page.getByRole('dialog').getByRole('button', { name: '删除', exact: true }));
  await until(async () => (await hash()).endsWith(`/team/${space.id}/autopilots`), '删除后没有回到列表');
  await page.getByText(ap.title, { exact: true }).waitFor({ state: 'detached' });
  const left = await api('GET', `/team/v1/spaces/${space.id}/autopilots`, { token: me.token });
  assert.ok(!left.some((a) => a.id === ap.id), '服务端列表里还有删除的自动化');
});

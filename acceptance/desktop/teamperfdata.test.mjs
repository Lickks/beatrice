// Team · 性能 · 取数（桌面）：D-1823 ~ D-1825、D-1884 ~ D-1886（D-1826 ~ D-1828 在清单里写明不走端到端）。
// 共享数据（状态 / 成员 / 标签 / 空间列表…）走一份缓存，行内选择器第一次点击才挂真的，别处的改动经实时事件刷新。
// 团队空间、任务、状态经控制面对外接口准备；收尾删团队空间（连同状态、任务）和临时号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, test, USER } from './desktop.mjs';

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
  return { token: String(r.node_token), userId: String(r.user.id), name: String(r.user.display_name || r.user.username) };
}

async function createSpace() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

const createIssue = (space, body) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });
const getIssue = (issue) => api('GET', `/team/v1/issues/${issue.id}`);

async function until(pred, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(250);
  }
  assert.fail(label);
}

const viewMenu = () => page.getByRole('button', { name: /^视图：/ });
async function chooseMode(name) {
  await viewMenu().click(); // radix 菜单用真实点击打开
  await press(page.getByRole('menuitemradio', { name, exact: true }));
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

/** 页面上现在挂着的选项（真选择器打开后才有） */
const optionNames = () => page.getByRole('option').allInnerTexts().then((all) => all.map((t) => t.trim()));

test(acc.case('D-1884', '任务表格每行的状态按钮点之前不带菜单；点开后选项齐全，选「进行中」服务端状态当场变'), async () => {
  const space = await createSpace();
  const rows = [await createIssue(space, { status: 'todo' }), await createIssue(space, { status: 'todo' }), await createIssue(space, { status: 'todo' })];
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('表格');
  const table = page.getByRole('table', { name: '表格' });
  await table.waitFor();
  for (const r of rows) await table.locator(`[data-issue-id="${r.id}"]`).waitFor();

  // 点之前：每行的状态按钮都是延迟挂载的占位，页面上没有任何选项
  const triggers = table.locator('[data-issue-id] [data-deferred-popup][aria-label="状态"]');
  assert.equal(await triggers.count(), rows.length, '表格每行的状态按钮应是延迟挂载的占位');
  assert.equal(await page.getByRole('option').count(), 0, '没点之前页面上就有状态选项');

  const row = table.locator(`[data-issue-id="${rows[0].id}"]`);
  await press(row.getByRole('button', { name: '状态', exact: true }));
  await page.getByRole('option', { name: '进行中', exact: true }).waitFor();
  const names = await optionNames();
  for (const want of ['待办', '进行中', '已完成']) assert.ok(names.includes(want), `状态选项里缺「${want}」：${names}`);
  await press(page.getByRole('option', { name: '进行中', exact: true }));
  await until(async () => (await getIssue(rows[0])).status === 'in_progress', '选「进行中」后服务端状态没变');
  assert.ok(!page.url().includes(`/issues/${rows[0].id}`), '点状态按钮打开了任务详情');
});

test(acc.case('D-1885', '任务详情的子任务行同样：点之前没有菜单，点开选项齐全，选「已完成」服务端状态当场变'), async () => {
  const space = await createSpace();
  const parent = await createIssue(space, {});
  const kids = [];
  for (let i = 0; i < 3; i += 1) kids.push(await createIssue(space, { parent_id: parent.id, status: 'todo' }));
  await go(page, `#/team/${space.id}/issues/${parent.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
  const rowOf = (kid) => page.getByText(kid.identifier, { exact: true }).locator('xpath=ancestor::*[.//*[@data-deferred-popup]][1]');
  for (const kid of kids) await rowOf(kid).waitFor();

  assert.equal(await page.getByRole('option').count(), 0, '没点之前页面上就有状态选项');
  for (const kid of kids) {
    assert.equal(await rowOf(kid).locator('[data-deferred-popup]').first().getAttribute('aria-label'), '状态', '子任务行的状态按钮应是延迟挂载的占位');
  }
  await press(rowOf(kids[1]).getByRole('button', { name: '状态', exact: true }));
  await page.getByRole('option', { name: '已完成', exact: true }).waitFor();
  const names = await optionNames();
  for (const want of ['待办', '进行中', '已完成']) assert.ok(names.includes(want), `状态选项里缺「${want}」：${names}`);
  await press(page.getByRole('option', { name: '已完成', exact: true }));
  await until(async () => (await getIssue(kids[1])).status === 'done', '选「已完成」后子任务状态没变');
});

test(acc.case('D-1886', '任务页 → 项目页 → 回任务页：第一眼就有负责人名字，不先空一下再补'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { assignee_type: 'member', assignee_id: me.userId });
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('表格');
  await page.locator(`[data-issue-id="${issue.id}"]`).waitFor();
  await go(page, `#/team/${space.id}/projects`);
  await page.getByRole('heading', { name: '项目', exact: true }).waitFor();

  // 回来之前先挂监听：这一行第一次出现的那一刻，里面就该有负责人的名字
  await page.evaluate((id) => {
    window.__firstRow = null;
    const capture = () => {
      const el = document.querySelector(`[data-issue-id="${id}"]`);
      if (el && window.__firstRow === null) window.__firstRow = el.outerHTML + el.innerText;
    };
    window.__rowObserver?.disconnect();
    window.__rowObserver = new MutationObserver(capture);
    window.__rowObserver.observe(document.body, { childList: true, subtree: true });
  }, issue.id);
  await go(page, `#/team/${space.id}/issues`);
  const first = await until(() => page.evaluate(() => window.__firstRow), '回到任务页后这一行没有出现');
  await page.evaluate(() => window.__rowObserver?.disconnect());
  assert.ok(first.includes(me.name), `这一行第一次出现时负责人名字还没到（${me.name}）：${first.slice(0, 300)}`);
});

test(acc.case('D-1823', '别处改了状态名：开着的状态菜单 1.5 秒内换成新名字'), async () => {
  const space = await createSpace();
  const status = await api('POST', `/team/v1/spaces/${space.id}/statuses`, { body: { name: 'acc-验收前', category: 'started' } });
  const issue = await createIssue(space, { status: 'todo' });
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('表格');
  const row = page.locator(`[data-issue-id="${issue.id}"]`);
  await row.waitFor();
  await press(row.getByRole('button', { name: '状态', exact: true }));
  await page.getByRole('option', { name: 'acc-验收前', exact: true }).waitFor();

  await api('PATCH', `/team/v1/statuses/${status.id}`, { body: { name: 'acc-验收后' } });
  const patched = Date.now();
  await page.getByRole('option', { name: 'acc-验收后', exact: true }).waitFor({ timeout: 1_500 });
  assert.ok(Date.now() - patched < 2_000, '状态改名后菜单没有在 1.5 秒内更新');
  assert.equal(await page.getByRole('option', { name: 'acc-验收前', exact: true }).count(), 0, '菜单里还留着旧名字');
});

test(acc.case('D-1824', '个人模式下，别人给我指派任务：切换器里团队空间旁的待处理数量从 1 变 2，不用重新进入'), async () => {
  const username = accName('tmp').replace(/-/g, '_');
  const created = await admin('admin_operator_create', { username, display_name: username, node_id: 'node_a' });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: username });
  });
  const other = await login(username, String(created.initial_password));
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token: other.token, body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`, { token: other.token }));
  await api('POST', `/team/v1/spaces/${space.id}/members`, { token: other.token, body: { user_id: me.userId, role: 'member' } });
  const assign = (title) =>
    api('POST', `/team/v1/spaces/${space.id}/issues`, { token: other.token, body: { title, assignee_type: 'member', assignee_id: me.userId } });
  await assign('acc-第一条');

  await go(page, '#/settings?tab=general');
  await go(page, '#/cc-agent');
  const switcher = page.getByRole('button', { name: '切换模式', exact: true });
  await switcher.waitFor();
  const badge = async () => {
    await press(switcher);
    await page.getByRole('menuitem').first().waitFor();
    const text = await page.getByRole('menuitem', { name: new RegExp(space.name) }).innerText();
    await page.keyboard.press('Escape');
    return (text.split(space.name)[1] ?? '').trim();
  };
  await until(async () => (await badge()) === '1', '团队空间旁没有显示待处理数量 1');
  await assign('acc-第二条');
  await until(async () => (await badge()) === '2', '又指派一条后，待处理数量没有变成 2');
});

test(acc.case('D-1825', '空间设置里新建状态后回到任务表格：状态菜单里马上有它，不用刷新页面'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { status: 'todo' });
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('表格');
  const row = page.locator(`[data-issue-id="${issue.id}"]`);
  await row.waitFor();
  await press(row.getByRole('button', { name: '状态', exact: true }));
  await page.getByRole('option', { name: '待办', exact: true }).waitFor();
  await page.keyboard.press('Escape');

  await api('POST', `/team/v1/spaces/${space.id}/statuses`, { body: { name: 'acc-新状态', category: 'started' } });
  await until(async () => {
    await press(row.getByRole('button', { name: '状态', exact: true }));
    const found = (await page.getByRole('option', { name: 'acc-新状态', exact: true }).count()) > 0;
    await page.keyboard.press('Escape');
    return found;
  }, '别处新建的状态没有出现在任务表格的状态菜单里', 5_000);
});

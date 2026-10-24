// Team 外壳：D-201 切换器与团队布局；D-202 回到上次所在模式；D-203 个人模式下看得到各团队空间待处理数量。
// 团队空间、成员、任务都经控制面 /team/v1 对外接口准备，收尾删掉。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, go, detach, PASSWORD, press, test, USER } from './desktop.mjs';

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

async function createSpace(token) {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`, { token }));
  return space;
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

const switcher = () => page.getByRole('button', { name: '切换模式', exact: true });
const teamNav = () => page.getByRole('complementary', { name: '团队导航', exact: true });
const hash = () => page.evaluate(() => location.hash);

async function waitHash(pred, label) {
  const deadline = Date.now() + 10_000;
  let last;
  while (Date.now() < deadline) {
    last = await hash();
    if (pred(last)) return last;
    await page.waitForTimeout(200);
  }
  assert.fail(`${label}，当前地址 ${last}`);
}

/** 回到个人界面并重挂侧栏（设置页会卸掉侧栏），让切换器重新取团队空间列表。 */
async function freshSolo() {
  await go(page, '#/settings?tab=general');
  await go(page, '#/cc-agent');
  const toggle = page.getByRole('button', { name: '切换侧边栏', exact: true });
  if ((await toggle.getAttribute('aria-expanded')) === 'false') await press(toggle);
  await switcher().waitFor();
}

/** 下拉项里团队空间名后面的数字。 */
const badge = (text, space) => (text.split(space.name)[1] ?? '').trim();

async function openSwitcher() {
  await press(switcher());
  await page.getByRole('menuitem').first().waitFor();
}

async function enterSpace(space) {
  await openSwitcher();
  await press(page.getByRole('menuitem', { name: new RegExp(space.name) }));
  await waitHash((h) => h === `#/team/${space.id}/inbox`, '点了团队空间没有进到它的收件箱');
  await teamNav().waitFor();
}

test(acc.case('D-201', '切换器列出个人、团队空间和新建；进团队空间换成团队布局，切回个人复原'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  await freshSolo();

  await openSwitcher();
  const items = await page.getByRole('menuitem').allInnerTexts();
  assert.equal(items[0].trim(), '个人', `第一项应是「个人」：${items}`);
  assert.equal(items.at(-1).trim(), '新建团队空间', `最后一项应是「新建团队空间」：${items}`);
  assert.ok(items.some((t) => t.includes(space.name)), `下拉里没有 ${space.name}：${items}`);
  await page.keyboard.press('Escape');

  await enterSpace(space);
  const links = (await teamNav().getByRole('link').allInnerTexts()).map((t) => t.trim());
  assert.deepEqual(links, ['收件箱', '我的任务', '对话', '任务', '项目', '自动化', '数字员工', '小队', 'Skills', '用量', '设置']);
  for (const group of ['工作', 'AI 团队']) {
    assert.ok(await teamNav().getByText(group, { exact: true }).isVisible(), `导航里没有分组「${group}」`);
  }
  assert.ok(await page.getByRole('heading', { name: '收件箱', exact: true }).isVisible(), '中间不是收件箱');

  await openSwitcher();
  await press(page.getByRole('menuitem', { name: '个人', exact: true }));
  await waitHash((h) => h.startsWith('#/cc-agent'), '点了「个人」没有回到个人界面');
  await teamNav().waitFor({ state: 'detached' });
});

test(acc.case('D-202', '回到上次所在的模式'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  await freshSolo();
  await enterSpace(space);

  await press(teamNav().getByRole('link', { name: '任务', exact: true }));
  await waitHash((h) => h === `#/team/${space.id}/issues`, '点「任务」没有进任务页');
  await go(page, '#/settings?tab=general');
  await go(page, '#/'); // 打开桌面和退出全局设置都落到根路由
  await waitHash((h) => h.startsWith(`#/team/${space.id}/`), '没有回到上次所在的团队空间');

  await openSwitcher();
  await press(page.getByRole('menuitem', { name: '个人', exact: true }));
  await waitHash((h) => h.startsWith('#/cc-agent'), '点了「个人」没有回到个人界面');
  await go(page, '#/settings?tab=general');
  await go(page, '#/');
  await waitHash((h) => h.startsWith('#/cc-agent'), '切回个人后没有留在个人界面');
});

test(acc.case('D-203', '个人模式下切换器里看得到团队空间的待处理数量'), async () => {
  const me = await login(USER, PASSWORD);
  const username = accName('tmp').replace(/-/g, '_');
  const created = await admin('admin_operator_create', { username, display_name: username, node_id: 'node_a' });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: username });
  });
  const other = await login(username, String(created.initial_password));
  const space = await createSpace(other.token);
  await api('POST', `/team/v1/spaces/${space.id}/members`, { token: other.token, body: { user_id: me.userId, role: 'member' } });
  await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    token: other.token,
    body: { title: 'acc-待我处理', assignee_type: 'member', assignee_id: me.userId },
  });

  await freshSolo();
  const deadline = Date.now() + 15_000;
  let text = '';
  while (Date.now() < deadline) {
    await openSwitcher();
    text = await page.getByRole('menuitem', { name: new RegExp(space.name) }).innerText();
    if (badge(text, space) === '1') break;
    await page.keyboard.press('Escape');
    await page.waitForTimeout(1000);
  }
  assert.equal(badge(text, space), '1', `团队空间旁没有显示待处理数量 1：${text}`);
  await page.keyboard.press('Escape');
});

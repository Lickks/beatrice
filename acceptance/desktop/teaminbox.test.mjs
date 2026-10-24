// Team · 收件箱与订阅：D-232 收件箱列表、已读未读、归档与恢复；D-233 设置·通知关掉「评论」；
// D-254 收件箱地址带 ?issue= 时选中那一行（系统通知横幅点开的目标）；D-255 离开团队空间清掉那里的评论草稿。
// 临时号建团队空间、拉我进去、派任务和评论，都经控制面 /team/v1 对外接口准备，收尾删掉。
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

/** 临时号建 acc- 团队空间、把我拉进去、给我派一个任务；返回 { me, other, space, issue }。 */
async function setup() {
  const me = await login(USER, PASSWORD);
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
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    token: other.token,
    body: { title: accName('inbox-issue'), assignee_type: 'member', assignee_id: me.userId },
  });
  return { me, other, space, issue };
}

const commentAs = (who, issue, content) =>
  api('POST', `/team/v1/issues/${issue.id}/comments`, { token: who.token, body: { content } });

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

const teamNav = () => page.getByRole('complementary', { name: '团队导航', exact: true });
const inboxLink = () => teamNav().getByRole('link', { name: /^收件箱/ });
const rows = () => page.getByTestId('inbox-row');

async function until(pred, label, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await page.waitForTimeout(300);
  }
  assert.fail(label);
}

test(acc.case('D-232', '收件箱按任务合并一行；点开标已读、右侧是任务；标未读、归档、从已归档恢复'), async () => {
  const { other, space, issue } = await setup();
  await commentAs(other, issue, 'acc-收件箱评论');
  await go(page, `#/team/${space.id}/inbox`);
  await teamNav().waitFor();

  await until(async () => (await inboxLink().innerText()).replace('收件箱', '').trim() === '1', '侧栏「收件箱」旁没有显示 1');
  await until(async () => (await rows().count()) === 1, '收件箱里这个任务不是只有一行');
  const row = rows().first();
  assert.ok((await row.innerText()).includes('acc-收件箱评论'), '这一行没有显示那句评论');
  assert.equal(await row.getByTestId('inbox-unread-dot').count(), 1, '没有未读点');

  await press(row);
  await until(async () => (await row.getByTestId('inbox-unread-dot').count()) === 0, '点开后未读点没消失');
  await until(async () => (await inboxLink().innerText()).trim() === '收件箱', '点开后侧栏数字没消失');
  await page.getByText(issue.identifier, { exact: true }).first().waitFor();
  await page.getByText(issue.title, { exact: true }).first().waitFor();

  await row.click({ button: 'right' });
  await press(page.getByRole('menuitem', { name: '标为未读', exact: true }));
  await until(async () => (await row.getByTestId('inbox-unread-dot').count()) === 1, '标为未读后未读点没回来');

  await row.hover();
  await press(row.getByRole('button', { name: '归档', exact: true }));
  await until(async () => (await rows().count()) === 0, '归档后这一行没消失');

  await press(page.getByRole('button', { name: '已归档' }));
  await until(async () => (await rows().count()) === 1, '「已归档」里看不到它');
  await rows().first().hover();
  await press(rows().first().getByRole('button', { name: '取消归档', exact: true }));
  await until(async () => (await rows().count()) === 0, '恢复后它还留在「已归档」里');
  await press(page.getByRole('button', { name: '已归档' })); // 标题栏的返回
  await until(async () => (await rows().count()) === 1, '恢复后收件箱里没有它');
});

test(acc.case('D-233', '设置·通知关掉「评论」后不再收到评论通知，打开后恢复'), async () => {
  const { me, other, space, issue } = await setup();
  const commentsPref = async () => (await api('GET', `/team/v1/spaces/${space.id}/notification-preferences`, { token: me.token })).preferences?.comments;
  await go(page, `#/team/${space.id}/settings?tab=notifications`);
  const toggle = page.getByRole('switch', { name: '评论', exact: true });
  await until(async () => (await toggle.getAttribute('aria-checked')) === 'true' && (await toggle.isEnabled()), '「评论」开关没就绪');
  await press(toggle);
  await until(async () => (await toggle.getAttribute('aria-checked')) === 'false', '「评论」没关掉');
  await go(page, `#/team/${space.id}/inbox`);
  await go(page, `#/team/${space.id}/settings?tab=notifications`);
  await until(async () => (await toggle.getAttribute('aria-checked')) === 'false', '刷新后「评论」又开了');

  await commentAs(other, issue, 'acc-静音期间的评论');
  await go(page, `#/team/${space.id}/inbox`);
  await until(async () => (await rows().count()) === 1, '收件箱里没有派给我的任务');
  await page.waitForTimeout(2000);
  assert.ok(!(await rows().first().innerText()).includes('acc-静音期间的评论'), '关掉「评论」后还收到了评论通知');

  await go(page, `#/team/${space.id}/settings?tab=notifications`);
  await until(async () => (await toggle.isEnabled()), '「评论」开关没就绪');
  await press(toggle);
  await until(async () => (await toggle.getAttribute('aria-checked')) === 'true', '「评论」没打开');
  // 开关是乐观更新：等服务端存好再发评论，否则评论可能赶在偏好落库前到达、仍按静音处理
  await until(async () => (await commentsPref()) !== 'muted', '打开「评论」没存到服务端');
  await commentAs(other, issue, 'acc-恢复后的评论');
  await go(page, `#/team/${space.id}/inbox`);
  await until(async () => (await rows().first().innerText()).includes('acc-恢复后的评论'), '打开「评论」后没收到评论通知');
});

test(acc.case('D-254', '收件箱地址带 ?issue=<任务> 时选中这一行、右侧是这个任务'), async () => {
  const { me, other, space, issue } = await setup();
  await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    token: other.token,
    body: { title: accName('inbox-newer'), assignee_type: 'member', assignee_id: me.userId },
  });
  await go(page, `#/team/${space.id}/inbox?issue=${issue.id}`);
  await until(async () => (await rows().count()) === 2, '收件箱里不是两个任务');
  const selected = page.locator('[data-testid="inbox-row"][aria-current="true"]');
  await until(async () => (await selected.count()) === 1 && (await selected.innerText()).includes(issue.title), '选中的不是地址里那个任务');
  assert.ok(!(await rows().first().innerText()).includes(issue.title), '要选的任务排在第一行，看不出是按地址选中的');
  await page.getByText(issue.identifier, { exact: true }).first().waitFor();
});

/** 评论框的文字（富文本编辑器） */
const composerText = (box) => box.evaluate((el) => ('value' in el ? el.value : el.innerText));

test(acc.case('D-255', '离开团队空间后，那里没发出去的评论草稿被清掉'), async () => {
  const { me, other, space, issue } = await setup();
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  const composer = page.getByRole('textbox', { name: /^写评论/ });
  await composer.fill('acc-没发的草稿');
  await page.reload();
  await until(async () => (await composerText(composer).catch(() => '')).includes('acc-没发的草稿'), '刷新后草稿没了，看不出离开时清了');

  await go(page, `#/team/${space.id}/settings?tab=general`);
  await press(page.getByRole('button', { name: '离开', exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '离开', exact: true }));
  await until(async () => page.url().includes('#/cc-agent'), '离开后没回到 Solo');

  await api('POST', `/team/v1/spaces/${space.id}/members`, { token: other.token, body: { user_id: me.userId, role: 'member' } });
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
  await composer.waitFor();
  assert.equal((await composerText(composer)).trim(), '', '离开团队空间后草稿还在');
});

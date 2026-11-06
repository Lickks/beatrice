// Team · 成员（补齐 Multica）：D-960 应用设置资料卡改名字，存到 Server、团队空间名册跟着变；
// D-961 真人头像用 Server 上的头像，点头像进成员详情；D-962 评论作者头像悬停弹资料卡；D-963 命令面板搜成员；
// D-964 看板开过之后去应用设置改名，不刷新回到看板，卡片负责人已是新名字（应用设置页不挂团队外壳，期间的实时事件也要接住）。
// 团队空间、数字员工、任务、评论经控制面 /team/v1 对外接口准备，收尾删掉；改过的名字、头像按原值放回。
// 头像要从系统文件框选图，界面驱动不了：D-961 / D-962 经接口设头像，看 Team 里显示的是它；
// 「本机没有头像而 Server 有就用 Server 的」由 main/awb/__tests__/awbProfile.test.ts 覆盖。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, TEAM_MODEL, test, USER } from './desktop.mjs';

let page;
let me;
const cleanups = [];

/** 1×1 PNG（红点），界面上按 src 认 */
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';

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

async function createSpace() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

async function createEmployee(space) {
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  cleanups.unshift(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  return emp;
}

/** 经接口给自己设头像，收尾放回原来的 */
async function setMyAvatar() {
  const original = await api('GET', '/team/v1/me/profile');
  await api('PATCH', '/team/v1/me/profile', { body: { avatar: PNG } });
  cleanups.unshift(() => api('PATCH', '/team/v1/me/profile', { body: { avatar: original.avatar } }));
}

before(async () => {
  ({ page } = await app());
  me = await login(USER, PASSWORD);
});
after(async () => {
  const errors = [];
  for (const fn of cleanups) {
    try { await fn(); } catch (error) { errors.push(error); }
  }
  try {
    if (page) await go(page, '#/cc-agent');
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾失败');
});

async function until(pred, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(250);
  }
  assert.fail(label);
}

const myLink = () => page.locator(`[data-member-link="${me.userId}"]`).first();

/** 在应用设置的资料卡里把名字改成 name */
async function renameInSettings(name) {
  await go(page, '#/settings');
  await press(page.getByRole('button', { name: '编辑名字和头像', exact: true }).last());
  const dialog = page.getByRole('alertdialog').or(page.getByRole('dialog')).filter({ hasText: '编辑个人资料' });
  await dialog.getByRole('textbox').fill(name);
  await press(dialog.getByRole('button', { name: '保存', exact: true }));
  await dialog.waitFor({ state: 'detached' });
}

test(acc.case('D-960', '应用设置资料卡改名字：卡片和侧栏跟着变，存到 Server，团队空间名册里也是新名字'), async () => {
  const space = await createSpace();
  const original = (await api('GET', '/team/v1/me/profile')).display_name;
  const name = accName('name');
  try {
    await renameInSettings(name);
    await seen(page.getByText(name, { exact: true }).first(), '资料卡上没显示新名字');
    await until(async () => (await api('GET', '/team/v1/me/profile')).display_name === name, '新名字没存到 Server');
    await seen(page.getByRole('link', { name: `设置，当前用户：${name}` }).first(), '侧栏头像卡没跟着改名');
    await go(page, `#/settings?space=${space.id}&team=members`);
    await seen(page.getByRole('row').filter({ hasText: '（你）' }).filter({ hasText: name }), '成员名册里自己那行不是新名字');
  } finally {
    await renameInSettings(original);
    await until(async () => (await api('GET', '/team/v1/me/profile')).display_name === original, '名字没放回原来的');
  }
});

test(acc.case('D-964', '看板开过之后去应用设置改名，不刷新回到看板：卡片上负责人已是新名字'), async () => {
  const space = await createSpace();
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    body: { title: accName('issue'), status: 'backlog', assignee_type: 'member', assignee_id: me.userId },
  });
  const original = (await api('GET', '/team/v1/me/profile')).display_name;
  const name = accName('name');
  const assignee = () => page.locator(`[data-issue-id="${issue.id}"]`).getByTestId('card-assignee');
  await go(page, `#/team/${space.id}/issues`);
  await page.getByRole('button', { name: /^视图：/ }).click(); // radix 菜单用真实点击打开
  await press(page.getByRole('menuitemradio', { name: '看板', exact: true }));
  await until(async () => (await assignee().getAttribute('title').catch(() => null)) === original, '看板卡片负责人一开始不是我现在的名字');
  try {
    // 只改 hash、不刷新：团队缓存还是进设置页之前那份，只能靠实时事件更新
    await renameInSettings(name);
    await go(page, `#/team/${space.id}/issues`);
    await until(async () => (await assignee().getAttribute('title').catch(() => null)) === name, '回到看板后卡片负责人还是旧名字（设置页期间的实时事件丢了）');
  } finally {
    await renameInSettings(original);
    await until(async () => (await api('GET', '/team/v1/me/profile')).display_name === original, '名字没放回原来的');
  }
});

test(acc.case('D-961', 'Team 里的真人头像用 Server 上的头像；点头像进成员详情：名字、角色、名下数字员工、他的任务'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    body: { title: accName('issue'), assignee_type: 'member', assignee_id: me.userId },
  });
  await setMyAvatar();
  await go(page, `#/settings?space=${space.id}&team=members`);
  await seen(myLink().locator(`img[src="${PNG}"]`), '成员名册里自己那行不是 Server 上的头像');
  await press(myLink());
  await until(async () => (await page.evaluate(() => location.hash)) === `#/team/${space.id}/members/${me.userId}`, '点头像没进成员详情');

  const header = page.getByTestId('member-detail');
  await seen(header.locator(`img[src="${PNG}"]`), '成员详情标题区不是 Server 上的头像');
  const text = await header.innerText();
  assert.ok(text.includes('所有者') && text.includes('（你）'), `成员详情没写角色和「（你）」：${text}`);
  assert.ok(text.includes('数字员工（1）') && text.includes(emp.name), `成员详情没列名下的数字员工：${text}`);
  await seen(page.getByText(issue.title, { exact: true }), '「已分配」里没有分给我的任务');
  await press(page.getByRole('tab', { name: '已创建', exact: true }));
  await seen(page.getByText(issue.title, { exact: true }), '「已创建」里没有我建的任务');
  await press(header.getByRole('button', { name: emp.name }));
  await until(async () => (await page.evaluate(() => location.hash)) === `#/team/${space.id}/employees/${emp.id}`, '点名下员工没进员工详情');
});

test(acc.case('D-962', '评论作者头像是 Server 上的头像，指针停上去弹资料卡（名字、角色、名下数字员工），移开收起'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue') } });
  await api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content: `${accName('c')} 看一下` } });
  await setMyAvatar();
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  const face = myLink().locator(`img[src="${PNG}"]`);
  await seen(face, '评论作者头像不是 Server 上的头像', 10_000);
  await face.hover();
  const card = page.locator('[data-hover-card="member"]');
  await seen(card, '停在头像上没弹资料卡');
  const text = await card.innerText();
  assert.ok(text.includes('所有者') && text.includes('数字员工（1）') && text.includes(emp.name), `资料卡内容不对：${text}`);
  await page.mouse.move(5, 5);
  await card.waitFor({ state: 'detached', timeout: 5_000 });
});

test(acc.case('D-963', 'Ctrl+K 命令面板输入自己的用户名 →「成员」组里有自己，回车进成员详情'), async () => {
  const space = await createSpace();
  await go(page, `#/team/${space.id}/issues`);
  await page.keyboard.press('Control+K');
  const input = page.getByRole('combobox');
  await input.fill(USER);
  const palette = page.getByRole('dialog');
  await seen(palette.getByText('成员', { exact: true }), '命令面板里没有「成员」组');
  const profile = await api('GET', '/team/v1/me/profile');
  await seen(palette.getByRole('option', { name: profile.display_name }), '「成员」组里没有自己');
  await input.press('Enter');
  await until(async () => (await page.evaluate(() => location.hash)) === `#/team/${space.id}/members/${me.userId}`, '回车没进成员详情');
  await seen(page.getByTestId('member-detail'), '成员详情没打开');
});

// Team · 收件箱与订阅：D-2033 普通成员的删除任务入口（任务详情「…」）、D-2035 从任务打开时的收件箱已读；D-232 收件箱列表、已读未读、归档与恢复；D-233 设置·通知关掉「评论」；
// D-254 收件箱地址带 ?issue= 时选中那一行（角落角色点开的目标）；D-255 离开团队空间清掉那里的评论草稿；
// D-2244 Team 收件箱新通知弹角落角色（空间名、任务标题、主题色，点开落到收件箱，主窗口最大化在前台时浮在它上面，正在看时不弹）；
// D-750 已归档分页加载、服务端筛选；D-1022 筛选「没有数字员工在工作」；D-1280 详情头「标记为已完成」；D-1281 行上「正在工作」徽标；D-2080 任务页恢复已归档的通知。
// 临时号建团队空间、拉我进去、派任务和评论，都经控制面 /team/v1 对外接口准备，收尾删掉。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, go, detach, PASSWORD, press, showDevWindow, TEAM_MODEL, test, topWindowSizeAt, USER } from './desktop.mjs';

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
  await go(page, `#/settings?space=${space.id}&team=notifications`);
  const toggle = page.getByRole('switch', { name: '评论', exact: true });
  await until(async () => (await toggle.getAttribute('aria-checked')) === 'true' && (await toggle.isEnabled()), '「评论」开关没就绪');
  await press(toggle);
  await until(async () => (await toggle.getAttribute('aria-checked')) === 'false', '「评论」没关掉');
  await go(page, `#/team/${space.id}/inbox`);
  await go(page, `#/settings?space=${space.id}&team=notifications`);
  await until(async () => (await toggle.getAttribute('aria-checked')) === 'false', '刷新后「评论」又开了');

  await commentAs(other, issue, 'acc-静音期间的评论');
  await go(page, `#/team/${space.id}/inbox`);
  await until(async () => (await rows().count()) === 1, '收件箱里没有派给我的任务');
  await page.waitForTimeout(2000);
  assert.ok(!(await rows().first().innerText()).includes('acc-静音期间的评论'), '关掉「评论」后还收到了评论通知');

  await go(page, `#/settings?space=${space.id}&team=notifications`);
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

/** 角落角色窗口（main 管的透明窗，壳里写着点击信号 cindy-chibi-activate）；还没弹过时为 undefined */
function chibiToast() {
  return app().then(({ browser }) =>
    browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().startsWith('data:text/html') && p.url().includes('cindy-chibi-activate')));
}
const toastText = (toast) => toast.evaluate(() => ({
  source: document.getElementById('source')?.textContent ?? '',
  title: document.getElementById('title')?.textContent ?? '',
  body: document.getElementById('body')?.textContent ?? '',
  visible: document.visibilityState === 'visible',
  background: getComputedStyle(document.querySelector('.card')).backgroundColor,
}));

test(acc.case('D-2244', 'Team 收件箱新通知弹角落角色：空间名、任务标题、主题色；点开落到收件箱；主窗口最大化在前台时浮在它上面；正在看时不弹'), async () => {
  // 「角落角色」设成「始终弹出」（窗口在前台也弹），收尾还原
  await go(page, '#/settings?tab=general');
  const modes = page.getByRole('radiogroup', { name: '选择角落角色提示方式', exact: true });
  const before = await modes.getByRole('radio', { checked: true }).innerText();
  cleanups.push(async () => {
    await go(page, '#/settings?tab=general');
    await press(modes.getByRole('radio', { name: before.trim(), exact: true }));
  });
  await press(modes.getByRole('radio', { name: '始终弹出', exact: true }));

  await go(page, '#/cc-agent');
  await page.bringToFront();
  const { other, space, issue } = await setup(); // 临时号把任务派给我 → 我的收件箱来一条「已分配」

  let toast;
  await until(async () => {
    toast = await chibiToast();
    if (!toast) return false;
    const now = await toastText(toast).catch(() => null);
    return now?.visible && now.title === issue.title;
  }, '停在 Solo 页面时没弹出这条任务的角落角色', 20_000);
  const shown = await toastText(toast);
  assert.equal(shown.source.trim(), space.name, '卡片第一行不是团队空间的名字');
  // 卡片底色 = 主窗口当前主题的面板底色
  const expected = await page.evaluate(() => {
    const probe = document.createElement('div');
    probe.style.background = 'var(--cmd-palette-bg)';
    document.body.appendChild(probe);
    const color = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return color;
  });
  assert.equal(shown.background, expected, '卡片底色没跟 Beatrice 当前主题走');

  await toast.click('#pet');
  await until(async () => page.url().includes(`#/team/${space.id}/inbox?issue=${issue.id}`), '点角色后主窗口没打开这个空间的收件箱');
  const selected = page.locator('[data-testid="inbox-row"][aria-current="true"]');
  await until(async () => (await selected.count()) === 1 && (await selected.innerText()).includes(issue.title), '收件箱里选中的不是这个任务');

  // 停在团队页面、主窗口最大化在前台（角色上一轮已收起）时再来一条 → 角色浮在主窗口上面，不是只响一声
  await go(page, `#/team/${space.id}/issues`);
  showDevWindow(3);
  cleanups.push(() => showDevWindow(9));
  await commentAs(other, issue, 'acc-团队页面上的评论');
  await until(async () => {
    const now = await toastText(toast).catch(() => null);
    return now?.visible && now.body.includes('acc-团队页面上的评论');
  }, '停在团队页面时没弹出新评论的角落角色', 20_000);
  const at = await toast.evaluate(() => {
    const r = document.getElementById('chibi').getBoundingClientRect();
    const dpr = devicePixelRatio;
    return { x: Math.round((screenX + r.left + r.width / 2) * dpr), y: Math.round((screenY + r.top + r.height / 2) * dpr), w: Math.round(outerWidth * dpr) };
  });
  const [topWidth] = topWindowSizeAt(at.x, at.y);
  assert.ok(Math.abs(topWidth - at.w) <= 2, `角落角色压在别的窗口下面：角色位置最上层的窗口宽 ${topWidth}，角色窗口宽 ${at.w}`);

  // 正停在这个任务上：临时号再评论 → 收件箱有这条，但不弹
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.bringToFront();
  await page.getByText(issue.identifier, { exact: true }).first().waitFor();
  await commentAs(other, issue, 'acc-正在看时的评论');
  const me = await login(USER, PASSWORD);
  await until(async () => {
    const items = await api('GET', `/team/v1/spaces/${space.id}/inbox`, { token: me.token });
    return JSON.stringify(items).includes('acc-正在看时的评论');
  }, '我的收件箱没收到那条评论');
  await page.waitForTimeout(3_000);
  assert.ok(!(await toastText(toast)).body.includes('acc-正在看时的评论'), '正在看这个任务时还是弹了');
});

test(acc.case('D-255', '离开团队空间后，那里没发出去的评论草稿被清掉'), async () => {
  const { me, other, space, issue } = await setup();
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  const composer = page.getByRole('textbox', { name: /^写评论/ });
  await composer.fill('acc-没发的草稿');
  await page.reload();
  await until(async () => (await composer.innerText().catch(() => '')).includes('acc-没发的草稿'), '刷新后草稿没了，看不出离开时清了');

  await go(page, `#/settings?space=${space.id}&team=general`);
  await press(page.getByRole('button', { name: '离开', exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '离开', exact: true }));
  await until(async () => page.url().includes('#/cc-agent'), '离开后没回到 Solo');

  await api('POST', `/team/v1/spaces/${space.id}/members`, { token: other.token, body: { user_id: me.userId, role: 'member' } });
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
  await composer.waitFor();
  assert.equal((await composer.innerText()).trim(), '', '离开团队空间后草稿还在');
});

// D-261 归档后撤销与空状态；D-262 从任务页回到收件箱恢复选中；D-263 子任务结束通知带当时的子任务数；
// D-264 我的任务页签、按状态筛选的分组、从任务页回来；D-265 我的任务为空时新建任务。

/** 临时号建 acc- 团队空间、把我拉进去，不派任务；返回 { me, other, space }。 */
async function setupBare() {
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
  return { me, other, space };
}

const createIssue = (who, space, body) =>
  api('POST', `/team/v1/spaces/${space.id}/issues`, { token: who.token, body: { title: accName('issue'), ...body } });

test(acc.case('D-261', '收件箱归档后能撤销；收件箱空了只剩一个居中空状态，已归档空了有自己的文案'), async () => {
  const { space } = await setup();
  await go(page, `#/team/${space.id}/inbox`);
  await until(async () => (await rows().count()) === 1, '收件箱里没有派给我的任务');

  await rows().first().hover();
  await press(rows().first().getByRole('button', { name: '归档', exact: true }));
  await until(async () => (await rows().count()) === 0, '归档后这一行没消失');
  await press(page.getByRole('button', { name: '撤销', exact: true }));
  await until(async () => (await rows().count()) === 1, '点「撤销」后这一行没回来');

  await rows().first().hover();
  await press(rows().first().getByRole('button', { name: '归档', exact: true }));
  await until(async () => (await rows().count()) === 0, '再次归档后这一行没消失');
  await page.getByText('暂无通知', { exact: true }).waitFor();
  await page.getByRole('button', { name: '通知设置', exact: true }).waitFor();
  assert.equal(await page.getByText('选择一条通知查看详情').count(), 0, '收件箱空了右边还放着「选择一条通知」');

  await press(page.getByRole('button', { name: '已归档', exact: true }));
  await until(async () => (await rows().count()) === 1, '「已归档」里看不到它');
  await rows().first().hover();
  await press(rows().first().getByRole('button', { name: '取消归档', exact: true }));
  await page.getByText('暂无已归档通知', { exact: true }).waitFor();
  assert.equal(await page.getByText('暂无通知', { exact: true }).count(), 0, '已归档为空时显示的是收件箱的空文案');
});

test(acc.case('D-262', '收件箱「在任务页打开」后点面包屑「收件箱」回来，还选中原来那一行'), async () => {
  const { me, other, space, issue } = await setup();
  await createIssue(other, space, { title: accName('inbox-newer'), assignee_type: 'member', assignee_id: me.userId });
  await go(page, `#/team/${space.id}/inbox`);
  await until(async () => (await rows().count()) === 2, '收件箱里不是两个任务');
  await press(rows().filter({ hasText: issue.title }));
  await press(page.getByRole('button', { name: '在任务页打开', exact: true }));
  await until(async () => page.url().includes(`/issues/${issue.id}`), '没有进入任务页');
  await press(page.getByRole('button', { name: '收件箱', exact: true }));
  await until(async () => page.url().includes('/inbox'), '点面包屑「收件箱」没回到收件箱');
  const selected = page.locator('[data-testid="inbox-row"][aria-current="true"]');
  await until(async () => (await selected.count()) === 1 && (await selected.innerText()).includes(issue.title), '回来后选中的不是原来那一行');
  await page.getByText(issue.identifier, { exact: true }).first().waitFor();
});

test(acc.case('D-263', '子任务结束通知写明当时结束了几个子任务，动态里写明是哪条唤醒'), async () => {
  const { me, other, space } = await setupBare();
  const parent = await createIssue(other, space, { title: accName('parent'), status: 'todo', assignee_type: 'member', assignee_id: me.userId });
  await createIssue(other, space, { title: accName('child'), parent_id: parent.id, status: 'done' });
  await go(page, `#/team/${space.id}/inbox`);
  const row = rows().filter({ hasText: parent.title });
  await until(async () => (await row.count()) === 1 && (await row.innerText()).includes('1 个子任务已全部结束'), '通知没写「1 个子任务已全部结束」');
  await press(row);
  await page.getByText('唤醒已触发：当子任务全部结束时 · 1/1 已结束').waitFor();
});

test(acc.case('D-264', '我的任务：页签在标题旁；按状态筛选只剩那一组；点开任务后点面包屑「我的任务」回到原页签'), async () => {
  const { me, space } = await setupBare();
  const doing = await createIssue(me, space, { title: accName('doing'), status: 'in_progress' });
  const todo = await createIssue(me, space, { title: accName('todo'), status: 'todo' });
  await go(page, `#/team/${space.id}/my-issues`);
  await page.getByRole('button', { name: /^视图：/ }).click(); // 默认是看板，这条断言的是列表分组
  await press(page.getByRole('menuitemradio', { name: '列表', exact: true }));
  const heading = page.getByRole('heading', { name: /^我的任务/ });
  await heading.getByRole('tab', { name: '我创建的', exact: true }).waitFor();
  await press(heading.getByRole('tab', { name: '我创建的', exact: true }));
  await page.getByText(todo.title, { exact: true }).waitFor();

  await press(page.getByRole('button', { name: '筛选', exact: true }));
  await press(page.getByRole('button', { name: '状态', exact: true }));
  await press(page.getByRole('listbox', { name: '状态' }).getByRole('option', { name: '进行中', exact: true }));
  await page.keyboard.press('Escape');
  await until(async () => (await page.getByText(todo.title, { exact: true }).count()) === 0, '筛「进行中」后待办任务还在');
  const groups = await page.locator('section[data-status]').evaluateAll((els) => els.map((e) => e.getAttribute('data-status')));
  assert.deepEqual(groups, ['in_progress'], '筛「进行中」后还列着别的状态分组');

  await press(page.getByText(doing.title, { exact: true }));
  await until(async () => page.url().includes(`/issues/${doing.id}`), '没有进入任务页');
  await press(page.getByRole('button', { name: '我的任务', exact: true }));
  await until(async () => page.url().includes('/my-issues'), '点面包屑「我的任务」没回去');
  const tab = page.getByRole('tab', { name: '我创建的', exact: true });
  await until(async () => (await tab.getAttribute('aria-selected')) === 'true', '回来后不在「我创建的」页签');
});

test(acc.case('D-265', '我的任务为空时居中提示并能直接新建任务'), async () => {
  const { space } = await setupBare();
  await go(page, `#/team/${space.id}/my-issues`);
  await page.getByText('还没有分配给你的任务', { exact: true }).waitFor();
  await press(page.getByRole('button', { name: '新建任务', exact: true }));
  await page.getByRole('dialog', { name: '新建任务' }).waitFor();
  await page.keyboard.press('Escape');
});

test(acc.case('D-280', '状态变更通知里的状态名和任务里显示的一致'), async () => {
  const { other, space, issue } = await setup();
  await api('PATCH', `/team/v1/issues/${issue.id}`, { token: other.token, body: { status: 'in_review' } });
  await go(page, `#/team/${space.id}/inbox`);
  const row = rows().filter({ hasText: issue.title });
  await until(async () => (await row.count()) === 1 && (await row.innerText()).includes('状态设为 待验收'), '通知没写「状态设为 待验收」');
});

test(acc.case('D-750', '已归档滚到底加载更早的；筛选覆盖全部归档，不只已加载的那页'), async () => {
  const { me, other, space, issue } = await setup();
  // 最早派的那个是唯一「紧急」的，再派 51 个，一页 50 组放不下它
  await api('PATCH', `/team/v1/issues/${issue.id}`, { token: other.token, body: { priority: 'urgent' } });
  for (let n = 0; n < 51; n += 1) {
    await api('POST', `/team/v1/spaces/${space.id}/issues`, {
      token: other.token,
      body: { title: accName(`arch-${n}`), assignee_type: 'member', assignee_id: me.userId },
    });
  }
  await api('POST', `/team/v1/spaces/${space.id}/inbox/archive-all`, { token: me.token });
  await go(page, `#/team/${space.id}/inbox`);
  await press(page.getByRole('button', { name: '已归档' }));
  await until(async () => (await rows().count()) === 50, '「已归档」第一页不是 50 行');
  assert.equal(await rows().filter({ hasText: issue.title }).count(), 0, '最早那个不该在第一页');

  await rows().last().scrollIntoViewIfNeeded();
  await page.getByRole('button', { name: /加载更多|加载中/ }).scrollIntoViewIfNeeded();
  await until(async () => (await rows().count()) === 52, '滚到底没有加载出更早的归档', 20_000);
  assert.equal(await page.getByRole('button', { name: '加载更多', exact: true }).count(), 0, '翻完了还显示「加载更多」');

  // 回到收件箱再进来（又只剩第一页），按「紧急」筛选 → 服务端筛，翻页外的那个也出来
  await press(page.getByRole('button', { name: '已归档' }));
  await press(page.getByRole('button', { name: '已归档' }));
  await until(async () => (await rows().count()) === 50, '重新进「已归档」不是第一页 50 行');
  await press(page.getByRole('button', { name: '筛选收件箱', exact: true }));
  const priority = page.getByRole('menuitem', { name: '优先级', exact: true });
  await priority.hover();
  await priority.press('ArrowRight');
  const urgent = page.getByRole('menuitemcheckbox', { name: /紧急/ });
  await until(async () => (await urgent.innerText()).includes('1'), '筛选菜单里「紧急」的计数不是全部归档里的 1');
  await press(urgent);
  await page.keyboard.press('Escape');
  await until(async () => (await rows().count()) === 1 && (await rows().first().innerText()).includes(issue.title),
    '按「紧急」筛选没有只列出翻页外的那个任务');
});

test(acc.case('D-1022', '收件箱筛选「没有数字员工在工作」：隐藏正有员工在跑的任务、菜单项带数量，停掉后恢复；已归档视图里没有这一项'), async () => {
  const { me, other, space, issue } = await setup();
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    token: other.token,
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  cleanups.unshift(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  const busy = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    token: other.token,
    body: { title: accName('busy-issue'), assignee_type: 'member', assignee_id: me.userId },
  });
  await commentAs(other, busy, `[@acc](mention://employee/${emp.id}) acc 先运行 \`sleep 60\` 再回复 OK`);
  const runs = () => api('GET', `/team/v1/issues/${busy.id}/runs`, { token: other.token });
  const stopRuns = async () => {
    for (const r of await runs()) await api('POST', `/team/v1/runs/${r.id}/cancel`, { token: other.token }).catch(() => {});
  };
  cleanups.unshift(stopRuns);
  await until(async () => (await runs()).some((r) => ['queued', 'dispatched', 'running'].includes(r.status)), '员工没有开始在这个任务上跑');

  await go(page, `#/team/${space.id}/inbox`);
  await until(async () => (await rows().count()) === 2, '收件箱里不是两个任务');
  await press(page.getByRole('button', { name: '筛选收件箱', exact: true }));
  const idle = page.getByRole('menuitemcheckbox', { name: /没有数字员工在工作/ });
  assert.ok((await idle.innerText()).includes('1'), '菜单项上的数量不是 1（只有 acc 的那个任务没人在跑）');
  await press(idle);
  await page.keyboard.press('Escape');
  await until(async () => (await rows().count()) === 1 && (await rows().first().innerText()).includes(issue.title),
    '勾上后没有只剩没人在跑的那个任务');

  await stopRuns();
  await until(async () => (await rows().count()) === 2, '员工停了之后，那个任务没回到列表里');

  await press(page.getByRole('button', { name: '已归档' }));
  await press(page.getByRole('button', { name: '筛选收件箱', exact: true }));
  assert.equal(await page.getByRole('menuitemcheckbox', { name: /没有数字员工在工作/ }).count(), 0, '已归档视图里不该有这一项');
  await page.keyboard.press('Escape');
});

test(acc.case('D-1280', '收件箱选中一条通知，详情头的「标记为已完成」把任务改成已完成并归档这条通知，选中的行消失'), async () => {
  const { me, space, issue } = await setup();
  await go(page, `#/team/${space.id}/inbox`);
  await until(async () => (await rows().count()) === 1, '收件箱里没有派给我的任务');
  await press(rows().first());
  const done = page.getByRole('button', { name: '标记为已完成', exact: true });
  await done.waitFor();
  await press(done);
  await until(async () => (await rows().count()) === 0, '点「标记为已完成」后这一行没消失');
  await until(async () => (await api('GET', `/team/v1/issues/${issue.id}`, { token: me.token })).status === 'done', '任务没变成已完成');
  // 任务已完成时同一个按钮变成「归档」（不再改状态）
  await press(page.getByRole('button', { name: '已归档', exact: true }));
  await until(async () => (await rows().count()) === 1, '「已归档」里看不到它');
});

test(acc.case('D-1281', '收件箱里有数字员工在跑的任务，行右侧时间旁显示「正在工作」，停掉后徽标消失；没人在跑的任务没有徽标'), async () => {
  const { me, other, space, issue } = await setup();
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    token: other.token,
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  cleanups.unshift(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  const busy = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    token: other.token,
    body: { title: accName('busy-issue'), assignee_type: 'member', assignee_id: me.userId },
  });
  await commentAs(other, busy, `[@acc](mention://employee/${emp.id}) acc 先运行 \`sleep 60\` 再回复 OK`);
  const runs = () => api('GET', `/team/v1/issues/${busy.id}/runs`, { token: other.token });
  const stopRuns = async () => {
    for (const r of await runs()) await api('POST', `/team/v1/runs/${r.id}/cancel`, { token: other.token }).catch(() => {});
  };
  cleanups.unshift(stopRuns);
  await until(async () => (await runs()).some((r) => ['queued', 'dispatched', 'running'].includes(r.status)), '员工没有开始在这个任务上跑');

  await go(page, `#/team/${space.id}/inbox`);
  await until(async () => (await rows().count()) === 2, '收件箱里不是两个任务');
  const rowOf = (title) => rows().filter({ hasText: title });
  const badge = (title) => rowOf(title).getByTestId('inbox-activity-badge');
  await until(async () => (await badge(busy.title).count()) === 1, '有员工在跑的任务行上没有徽标');
  assert.equal(await badge(issue.title).count(), 0, '没人在跑的任务不该有徽标');
  // 刚派发还没开跑时是「排队中」，开跑后是「正在工作」
  await until(async () => (await badge(busy.title).innerText()).includes('正在工作'), '员工开跑后徽标不是「正在工作」', 60_000);

  await stopRuns();
  await until(async () => (await badge(busy.title).count()) === 0, '员工停了之后徽标没消失');
});

test(acc.case('D-2033', '普通成员打开 owner 建的任务：「…」里「删除任务」灰着点不了；打开自己建的任务：能删'), async () => {
  const { me: mine, space, issue } = await setup();
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
  await press(page.getByRole('button', { name: '更多操作', exact: true }));
  const del = page.getByRole('menuitem', { name: '删除任务', exact: true });
  await del.waitFor();
  assert.ok(
    (await del.getAttribute('data-disabled')) !== null || (await del.getAttribute('aria-disabled')) === 'true',
    '别人建的任务，「删除任务」没有灰掉',
  );
  await page.keyboard.press('Escape');

  const own = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token: mine.token, body: { title: accName('mine') } });
  await go(page, `#/team/${space.id}/issues/${own.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
  await press(page.getByRole('button', { name: '更多操作', exact: true }));
  await press(page.getByRole('menuitem', { name: '删除任务', exact: true }));
  await press(page.getByRole('button', { name: '删除', exact: true }));
  await until(async () => {
    try {
      await api('GET', `/team/v1/issues/${own.id}`, { token: mine.token });
      return false;
    } catch {
      return true;
    }
  }, '删除自己建的任务没成功');
});

test(acc.case('D-2035', '从任务列表打开一条有未读通知的任务：收件箱未读数减掉；在收件箱里标为未读后，嵌在收件箱里的任务不会把它再标已读'), async () => {
  const { other, space, issue } = await setup();
  await commentAs(other, issue, 'acc-打开前的评论');
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
  await until(async () => (await inboxLink().innerText()).trim() === '收件箱', '打开任务后侧栏未读数没减掉');
  await go(page, `#/team/${space.id}/inbox`);
  await until(async () => (await rows().count()) === 1, '收件箱里没有这一行');
  assert.equal(await rows().first().getByTestId('inbox-unread-dot').count(), 0, '收件箱里这一行还是未读');

  await press(rows().first()); // 点开：收件箱自己标已读，右侧嵌入任务详情
  await page.getByText(issue.title, { exact: true }).first().waitFor();
  await rows().first().click({ button: 'right' });
  await press(page.getByRole('menuitem', { name: '标为未读', exact: true }));
  await until(async () => (await rows().first().getByTestId('inbox-unread-dot').count()) === 1, '标为未读没生效');
  await page.waitForTimeout(3000);
  assert.equal(await rows().first().getByTestId('inbox-unread-dot').count(), 1, '嵌在收件箱里的任务把它又标已读了');
});

test(acc.case('D-2080', '任务的通知已归档时，直接打开任务页，头部有「恢复到收件箱」，点了通知回到收件箱，按钮消失'), async () => {
  const { me, space, issue } = await setup();
  await api('POST', `/team/v1/spaces/${space.id}/inbox/archive-all`, { token: me.token });
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  const restore = page.getByRole('button', { name: '恢复到收件箱', exact: true });
  await restore.waitFor();
  await press(restore);
  await until(async () => {
    const list = await api('GET', `/team/v1/spaces/${space.id}/inbox`, { token: me.token });
    return list.some((i) => i.issue_id === issue.id && !i.archived);
  }, '点了以后通知没回到收件箱');
  await restore.waitFor({ state: 'detached' });
});

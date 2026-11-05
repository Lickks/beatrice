// Team · 任务未读（桌面）：D-2073 置顶任务的未读圆点（数字员工跑完亮、打开即灭）；D-2074 「已读状态」筛选；D-2075 保存的视图带上它。
// 团队空间、数字员工、任务、置顶经控制面对外接口准备；收尾删团队空间（视图、置顶随空间一起删）。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, press, TEAM_MODEL, test, USER } from './desktop.mjs';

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
  return { token: String(r.node_token), userId: String(r.user.id) };
}

async function createSpace() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

const createIssue = (space, body) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });
const pin = (space, issue) => api('POST', `/team/v1/spaces/${space.id}/pins`, { body: { item_type: 'issue', item_id: issue.id } });

async function until(pred, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(300);
  }
  assert.fail(label);
}

const teamNav = () => page.getByRole('complementary', { name: '团队导航', exact: true });
const pinLink = (issue) => teamNav().getByRole('link', { name: new RegExp(issue.title) });
const dotOn = (issue) => pinLink(issue).getByTestId('pin-unread-dot');

before(async () => {
  ({ page } = await app());
  me = await login(USER, PASSWORD);
});
after(async () => {
  const errors = [];
  for (const fn of cleanups.reverse()) {
    try { await fn(); } catch (error) { errors.push(error); }
  }
  try {
    await go(page, '#/cc-agent');
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾失败');
});

test(acc.case('D-2073', '置顶任务：数字员工跑完派给我的任务后行右侧亮圆点，点开它圆点消失（不刷新）；没派给数字员工的任务不亮'), async () => {
  const space = await createSpace();
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', access: 'space', model: TEAM_MODEL },
  });
  const x = await createIssue(space, { title: accName('unread-x'), assignee_type: 'employee', assignee_id: emp.id });
  const y = await createIssue(space, { title: accName('unread-y') });
  await pin(space, x);
  await pin(space, y);
  await go(page, `#/team/${space.id}/issues`);
  await until(async () => (await dotOn(x).count()) === 1, '运行结束后置顶的任务没亮圆点', 600_000);
  assert.equal(await dotOn(y).count(), 0, '没派给数字员工的任务不该亮');
  await pinLink(x).click();
  await until(async () => (await dotOn(x).count()) === 0, '打开任务后圆点没消失', 15_000);
});

test(acc.case('D-2074', '任务页「筛选」里「已读状态」选「未读」只剩未读的任务，筛选条出现 chip，点 × 恢复全部'), async () => {
  const space = await createSpace();
  const a = await createIssue(space, { title: accName('read-a') });
  const b = await createIssue(space, { title: accName('read-b') });
  await go(page, `#/team/${space.id}/issues`);
  await page.locator(`[data-issue-id="${a.id}"]`).waitFor();
  await page.locator(`[data-issue-id="${b.id}"]`).waitFor();
  await press(page.getByRole('button', { name: '筛选', exact: true }));
  await press(page.getByRole('button', { name: '已读状态', exact: true }));
  await press(page.getByRole('option', { name: '未读', exact: true }));
  await page.keyboard.press('Escape');
  await page.locator('[data-filter-chip="read_state"]').waitFor();
  await page.locator(`[data-issue-id="${a.id}"]`).waitFor({ state: 'detached' });
  await page.locator(`[data-issue-id="${b.id}"]`).waitFor({ state: 'detached' });
  await press(page.locator('[data-filter-chip="read_state"]').getByRole('button'));
  await page.locator(`[data-issue-id="${a.id}"]`).waitFor();
  await page.locator(`[data-issue-id="${b.id}"]`).waitFor();
});

test(acc.case('D-2075', '「已读状态：未读」存成视图，切走再点回来筛选仍在，列表只剩未读的任务'), async () => {
  const space = await createSpace();
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', access: 'space', model: TEAM_MODEL },
  });
  const x = await createIssue(space, { title: accName('view-x'), assignee_type: 'employee', assignee_id: emp.id });
  const y = await createIssue(space, { title: accName('view-y') });
  await go(page, `#/team/${space.id}/issues`);
  await page.locator(`[data-issue-id="${y.id}"]`).waitFor();
  await press(page.getByRole('button', { name: '筛选', exact: true }));
  await press(page.getByRole('button', { name: '已读状态', exact: true }));
  await press(page.getByRole('option', { name: '未读', exact: true }));
  await page.keyboard.press('Escape');
  await page.locator('[data-filter-chip="read_state"]').waitFor();
  // 数字员工跑完后 X 才会出现在「未读」里（运行结束的实时事件刷新列表）
  await page.locator(`[data-issue-id="${x.id}"]`).waitFor({ timeout: 600_000 });
  await page.locator(`[data-issue-id="${y.id}"]`).waitFor({ state: 'detached' });

  const name = accName('unread-view');
  await page.getByRole('button', { name: /^视图：/ }).click();
  await press(page.getByRole('menuitem', { name: '保存当前视图…', exact: true }));
  const dialog = page.getByRole('dialog', { name: '保存视图' });
  await dialog.getByRole('textbox', { name: '视图名称' }).fill(name);
  await press(dialog.getByRole('button', { name: '保存', exact: true }));
  await page.locator('[data-filter-chip="read_state"]').waitFor();

  await go(page, `#/team/${space.id}/issues`);
  await page.getByRole('button', { name: /^视图：/ }).click();
  await press(page.getByRole('menuitemradio', { name, exact: true }));
  await page.locator('[data-filter-chip="read_state"]').waitFor();
  await page.locator(`[data-issue-id="${x.id}"]`).waitFor();
  await page.locator(`[data-issue-id="${y.id}"]`).waitFor({ state: 'detached' });
});

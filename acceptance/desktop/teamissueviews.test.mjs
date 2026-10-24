// Team · 任务视图（桌面）：D-239 ~ D-240。
// 团队空间、任务经控制面对外接口准备；收尾删团队空间（视图、置顶随空间一起删）。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, press, test, USER } from './desktop.mjs';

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

const modeRadio = (name) => page.getByRole('radio', { name, exact: true });

before(async () => {
  ({ page } = await app());
  me = await login(USER, PASSWORD);
});
after(async () => {
  const errors = [];
  for (const fn of cleanups) {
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

test(acc.case('D-239', '表格：选列、表头排序、列内改状态、批量改优先级与删除；泳道、甘特、在工作筛选'), async () => {
  const space = await createSpace();
  const a = await createIssue(space, { title: 'acc-a', start_date: '2026-01-05', due_date: '2026-01-09' });
  const b = await createIssue(space, { title: 'acc-b' });
  const c = await createIssue(space, { title: 'acc-c' });
  await go(page, `#/team/${space.id}/issues`);
  await press(modeRadio('表格'));
  const table = page.getByRole('table', { name: '表格' });
  await table.waitFor();

  await press(page.getByRole('button', { name: '显示', exact: true }));
  await page.getByRole('checkbox', { name: '编号', exact: true }).check();
  await page.keyboard.press('Escape');
  await table.getByRole('columnheader', { name: '编号' }).waitFor();

  const header = table.getByRole('columnheader', { name: /^标题/ }).getByRole('button');
  await press(header);
  await until(async () => (await header.getAttribute('aria-sort')) === 'ascending', '点「标题」后没有按标题升序');
  await press(header);
  await until(async () => (await header.getAttribute('aria-sort')) === 'descending', '再点「标题」没有变成降序');

  const rowA = table.locator(`[data-issue-id="${a.id}"]`);
  await press(rowA.getByRole('button', { name: '状态', exact: true }));
  await press(page.getByRole('option', { name: '进行中', exact: true }));
  await until(async () => (await getIssue(a)).status === 'in_progress', '表格里改状态没写到服务端');

  for (const issue of [a, b]) await page.getByRole('checkbox', { name: `选中 ${issue.identifier}`, exact: true }).check();
  const bar = page.getByRole('toolbar', { name: '批量操作' });
  await bar.getByText('已选 2 条').waitFor();
  await press(bar.getByRole('button', { name: '优先级', exact: true }));
  await press(page.getByRole('option', { name: '高', exact: true }));
  await until(async () => (await getIssue(a)).priority === 'high' && (await getIssue(b)).priority === 'high', '批量改优先级没生效');

  await page.getByRole('checkbox', { name: `选中 ${a.identifier}`, exact: true }).uncheck();
  await page.getByRole('checkbox', { name: `选中 ${b.identifier}`, exact: true }).uncheck();
  await page.getByRole('checkbox', { name: `选中 ${c.identifier}`, exact: true }).check();
  await press(bar.getByRole('button', { name: '删除', exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }));
  await table.locator(`[data-issue-id="${c.id}"]`).waitFor({ state: 'detached' });

  await press(modeRadio('泳道'));
  await page.locator('[data-lane="none"]').getByText('无负责人').waitFor();
  await press(modeRadio('甘特'));
  await page.getByRole('button', { name: `${a.identifier} 2026-01-05 → 2026-01-09` }).waitFor();
  await page.getByRole('list', { name: '没有日期' }).locator(`[data-issue-id="${b.id}"]`).waitFor();

  await press(page.getByRole('button', { name: '有数字员工在工作' }));
  const chip = page.locator('[data-filter-chip="working"]');
  await chip.waitFor();
  await press(chip.getByRole('button'));
  await chip.waitFor({ state: 'detached' });
  await press(modeRadio('列表'));
});

test(acc.case('D-240', '保存视图：保存、切回、改了再保存、改名置顶、从侧栏打开、删除'), async () => {
  const space = await createSpace();
  const high = await createIssue(space, { priority: 'high' });
  const low = await createIssue(space, { priority: 'low' });
  await go(page, `#/team/${space.id}/issues`);
  await page.locator(`[data-issue-id="${low.id}"]`).waitFor();

  await press(page.getByRole('button', { name: '优先级', exact: true }));
  await press(page.getByRole('option', { name: '高', exact: true }));
  await page.keyboard.press('Escape');
  await page.locator(`[data-issue-id="${low.id}"]`).waitFor({ state: 'detached' });
  await press(modeRadio('看板'));

  const name = accName('view');
  await press(page.getByRole('button', { name: '保存视图', exact: true }));
  const dialog = page.getByRole('dialog', { name: '保存视图' });
  await dialog.getByRole('textbox', { name: '视图名称' }).fill(name);
  await dialog.getByRole('checkbox', { name: '共享给团队' }).check();
  await press(dialog.getByRole('button', { name: '保存', exact: true }));
  const viewTab = page.getByRole('tab', { name, exact: true });
  await until(async () => (await viewTab.getAttribute('aria-selected')) === 'true', '保存后视图没有被选中');
  const views = await api('GET', `/team/v1/spaces/${space.id}/issue-views`);
  const saved = views.find((v) => v.name === name);
  assert.ok(saved?.shared, '视图没有共享');

  await press(page.getByRole('tab', { name: '全部任务', exact: true }));
  await press(viewTab);
  await until(async () => (await modeRadio('看板').getAttribute('aria-checked')) === 'true', '打开视图没回到看板');
  await page.locator(`[data-issue-id="${high.id}"]`).waitFor();
  assert.equal(await page.locator(`[data-issue-id="${low.id}"]`).count(), 0, '视图里不该有低优先级任务');

  await press(modeRadio('列表'));
  await press(page.getByRole('button', { name: '保存', exact: true }));
  await until(async () => (await api('GET', `/team/v1/spaces/${space.id}/issue-views`)).find((v) => v.id === saved.id)?.config.mode === 'list',
    '点「保存」后服务端视图的模式没变成列表');

  const renamed = accName('view');
  await press(page.getByRole('button', { name: '管理视图', exact: true }));
  const manage = page.getByRole('dialog', { name: '管理视图' });
  const row = manage.locator(`[data-view-id="${saved.id}"]`);
  await row.getByRole('textbox', { name: '视图名称' }).fill(renamed);
  await row.getByRole('textbox', { name: '视图名称' }).press('Enter');
  await press(row.getByRole('button', { name: '置顶到侧栏', exact: true }));
  await row.getByRole('button', { name: '取消置顶', exact: true }).waitFor();
  await press(manage.getByRole('button', { name: '关闭', exact: true }));

  await press(page.getByRole('tab', { name: '全部任务', exact: true }));
  const pinned = page.getByRole('navigation').getByRole('link', { name: renamed, exact: true });
  await press(pinned);
  await until(async () => (await page.getByRole('tab', { name: renamed, exact: true }).getAttribute('aria-selected')) === 'true',
    '点侧栏置顶没有打开这个视图');

  await press(page.getByRole('button', { name: '管理视图', exact: true }));
  await press(manage.locator(`[data-view-id="${saved.id}"]`).getByRole('button', { name: '删除', exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }));
  await manage.locator(`[data-view-id="${saved.id}"]`).waitFor({ state: 'detached' });
  await press(manage.getByRole('button', { name: '关闭', exact: true }));
  await page.getByRole('tab', { name: renamed, exact: true }).waitFor({ state: 'detached' });
  await pinned.waitFor({ state: 'detached' });
});

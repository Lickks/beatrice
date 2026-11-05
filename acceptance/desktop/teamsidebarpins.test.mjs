// Team · 侧栏置顶任务（桌面）：D-2062（右键精简菜单）、D-2063（菜单里停止运行）、D-2064（状态圈就地改状态）。
// 参考 Multica #9749、#9756。团队空间、任务、项目、工作流、数字员工经控制面对外接口准备；收尾删团队空间和数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, TEAM_MODEL, test, USER } from './desktop.mjs';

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

async function createEmployee(space) {
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: {
      name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space',
      instructions: '收到任务后先在 shell 里执行 sleep 120，然后只回复 OK。',
    },
  });
  cleanups.unshift(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  return emp;
}

const createIssue = (space, body) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });
const getIssue = (issue) => api('GET', `/team/v1/issues/${issue.id}`);

async function pin(space, issue) {
  await api('POST', `/team/v1/spaces/${space.id}/pins`, { body: { item_type: 'issue', item_id: issue.id } });
}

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

/** 置顶行（侧栏）：项目页上只有侧栏里有这个标题，不会和列表行重名 */
const pinRow = (issue) => page.getByRole('link', { name: new RegExp(issue.title) }).first();

/** 右键打开菜单，返回菜单 */
async function rightClick(locator) {
  await locator.click({ button: 'right' });
  const menu = page.getByTestId('team-context-menu');
  await menu.waitFor();
  const box = await menu.boundingBox();
  const view = page.viewportSize() ?? (await page.evaluate(() => ({ width: innerWidth, height: innerHeight })));
  assert.ok(box && box.y >= 0 && box.x >= 0 && box.y + box.height <= view.height + 1, `右键菜单不在窗口里：${JSON.stringify(box)}`);
  return menu;
}
const itemsOf = async (menu) => (await menu.getByRole('menuitem').allInnerTexts()).map((s) => s.trim());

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

test(acc.case('D-2062', '侧栏置顶的 acc- 任务右键 → 菜单头部是「编号」和标题，下面依次是「状态 ▸」「优先级 ▸」「负责人」（右边写当前值），再是「在新窗口打开」「取消置顶」「复制编号」；没有重命名、删除等项。点「复制编号」→ 弹出「已复制 编号」'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { status: 'todo', priority: 'high' });
  await pin(space, issue);
  const { identifier } = await getIssue(issue);
  await go(page, `#/team/${space.id}/projects`);

  const menu = await rightClick(pinRow(issue));
  await seen(menu.getByText(identifier, { exact: true }), '菜单头部没有任务编号');
  const items = await itemsOf(menu);
  assert.ok(items[0].startsWith('状态'), `第一项应是「状态 ▸」，实际 ${items[0]}`);
  assert.ok(items[1].startsWith('优先级'), `第二项应是「优先级 ▸」，实际 ${items[1]}`);
  assert.ok(items[2].startsWith('负责人'), `第三项应是「负责人」，实际 ${items[2]}`);
  assert.deepEqual(items.slice(3), ['在新窗口打开', '取消置顶', '复制编号'], '精简菜单的后半段不对');
  for (const gone of ['重命名任务', '新建子任务', '开始日期', '截止日期', '关系', '删除任务']) {
    assert.ok(!items.some((s) => s.startsWith(gone)), `精简菜单里不该有「${gone}」`);
  }

  await press(menu.getByRole('menuitem', { name: '复制编号', exact: true }));
  await seen(page.getByText(`已复制 ${identifier}`, { exact: true }), '点「复制编号」后没有提示');
});

test(acc.case('D-2063', '侧栏置顶的 acc- 任务派给 acc- 数字员工，它在跑的时候右键这一行 → 菜单末尾多一行「停止 <数字员工> 的运行」（红字）；点它 → 弹出「停止这次运行？」，点「取消」不停；再点一次并确认 → 运行变成「已停止」，菜单里这一行消失'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const issue = await createIssue(space, { status: 'in_progress', assignee_type: 'employee', assignee_id: emp.id });
  await pin(space, issue);
  const runs = () => api('GET', `/team/v1/issues/${issue.id}/runs`);
  await until(async () => (await runs()).some((r) => r.status === 'running'), '任务没有开始运行');
  await go(page, `#/team/${space.id}/projects`);
  const stopLabel = `停止 ${emp.name} 的运行`;

  let menu = await rightClick(pinRow(issue));
  await press(menu.getByRole('menuitem', { name: stopLabel, exact: true }));
  const dialog = page.getByRole('dialog', { name: '停止这次运行？' });
  await dialog.waitFor();
  await press(dialog.getByRole('button', { name: '取消', exact: true }));
  await dialog.waitFor({ state: 'detached' });
  assert.ok((await runs()).some((r) => r.status === 'running'), '点「取消」后运行还是被停了');

  menu = await rightClick(pinRow(issue));
  await press(menu.getByRole('menuitem', { name: stopLabel, exact: true }));
  await press(page.getByRole('dialog', { name: '停止这次运行？' }).getByRole('button', { name: '停止', exact: true }));
  await until(async () => !(await runs()).some((r) => r.status === 'running'), '确认停止后运行还在跑');

  menu = await rightClick(pinRow(issue));
  assert.ok(!(await itemsOf(menu)).includes(stopLabel), '运行停了，菜单里还有「停止」');
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached' });
});

test(acc.case('D-2064', '侧栏置顶的 acc- 任务属于一个有工作流的 acc- 项目（工作流只有「待办」「进行中」两步）→ 点这一行左边的状态圈 → 就地弹出状态列表，只列这两步，不打开任务页；选「进行中」→ 状态圈变成它的样子，任务详情状态也是进行中；点这一行的标题 → 照常打开任务'), async () => {
  const space = await createSpace();
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  const flow = await api('POST', `/team/v1/spaces/${space.id}/workflows`, {
    body: { name: accName('flow'), steps: [{ status_key: 'todo' }, { status_key: 'in_progress' }] },
  });
  await api('POST', `/team/v1/projects/${project.id}/workflow`, { body: { workflow_id: flow.id } });
  const issue = await createIssue(space, { status: 'todo', project_id: project.id });
  await pin(space, issue);
  await go(page, `#/team/${space.id}/projects`);

  await press(page.getByRole('button', { name: '状态', exact: true }).first());
  const options = page.getByRole('option');
  await seen(options.first(), '点状态圈后没有弹出状态列表');
  assert.equal(await options.count(), 2, '状态列表应只列工作流的两步');
  await press(page.getByRole('option', { name: '进行中', exact: true }));
  await until(async () => (await getIssue(issue)).status === 'in_progress', '选了「进行中」，服务端状态没变');
  assert.ok(page.url().includes(`#/team/${space.id}/projects`), '点状态圈不该打开任务页');

  await press(pinRow(issue));
  await seen(page.getByText(issue.title, { exact: false }).first(), '点标题没有打开任务');
});

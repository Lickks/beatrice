// Team · 团队空间与成员：D-204 新建团队空间后切进去；D-205 设置·成员；D-206 设置·通用改名称和任务前缀；
// D-289 中文名称生成 URL 时提示手动确认。
// 临时号、任务经控制面对外接口准备，团队空间收尾经接口删掉。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, test, USER } from './desktop.mjs';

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

async function tmpAccount() {
  const username = accName('tmp').replace(/-/g, '_');
  const created = await admin('admin_operator_create', { username, display_name: username, node_id: 'node_a' });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: username });
  });
  return { username, ...(await login(username, String(created.initial_password))) };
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

/** 进团队空间的某个设置分区（设置页按 ?tab= 切换）。 */
async function openSettings(space, tab) {
  await go(page, `#/team/${space.id}/settings?tab=${tab}`);
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor();
}

test(acc.case('D-204', '新建团队空间：URL 和前缀自动带出，建好后切进去'), async () => {
  const me = await login(USER, PASSWORD);
  const name = accName('team');
  await go(page, '#/cc-agent');
  await press(switcher());
  await press(page.getByRole('menuitem', { name: '新建团队空间', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建团队空间' });
  await dialog.getByLabel('名称', { exact: true }).fill(name);
  assert.equal(await dialog.getByLabel('URL', { exact: true }).inputValue(), name, 'URL 没有按名称自动生成');
  assert.equal(await dialog.getByLabel('任务前缀', { exact: true }).inputValue(), 'ACCT', '任务前缀没有按 URL 推导');
  await seen(dialog.getByText('创建后不可修改').first(), '没有提示 URL 建后不可改');
  await press(dialog.getByRole('button', { name: '创建', exact: true }));

  const h = await until(async () => {
    const value = await hash();
    return /^#\/team\/[^/]+\/inbox/.test(value) && value;
  }, '建好后没有切进新团队空间');
  const spaceId = decodeURIComponent(h.split('/')[2]);
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${spaceId}`, { token: me.token }));
  assert.ok((await switcher().innerText()).includes(name), '左上角切换器没有显示新团队空间');

  await openSettings({ id: spaceId }, 'general');
  const slug = page.getByLabel('URL', { exact: true });
  assert.equal(await slug.inputValue(), name);
  assert.ok(await slug.isDisabled(), '设置里的 URL 应不可修改');
});

test(acc.case('D-289', '新建团队空间：名称有中文时提示 URL 需要手动确认，手改后提示消失'), async () => {
  await go(page, '#/cc-agent');
  await press(switcher());
  await press(page.getByRole('menuitem', { name: '新建团队空间', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建团队空间' });
  const name = accName('team');
  try {
    await dialog.getByLabel('名称', { exact: true }).fill(`${name} 试建`);
    assert.equal(await dialog.getByLabel('URL', { exact: true }).inputValue(), name, 'URL 应去掉名称里的中文');
    await seen(dialog.getByText('URL 需要手动确认'), '名称有中文时没有提示 URL 需要手动确认');
    await dialog.getByLabel('URL', { exact: true }).fill(`${name}-x`);
    await dialog.getByText('URL 需要手动确认').waitFor({ state: 'detached' });
    await seen(dialog.getByText('只能用小写字母、数字和连字符，创建后不可修改。'), '手改 URL 后没有换回普通说明');
  } finally {
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
  }
});

test(acc.case('D-205', '设置·成员：搜索添加、改角色、移除；唯一所有者自己那行没有操作'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const other = await tmpAccount();
  await openSettings(space, 'members');

  await page.getByRole('region', { name: '添加成员', exact: true }).waitFor();
  await page.getByLabel('按名字搜索 Beatrice 用户').fill(other.username);
  const candidate = page.getByRole('listitem').filter({ hasText: other.username });
  await press(candidate.getByRole('button', { name: '添加', exact: true }));

  const row = page.getByRole('row').filter({ hasText: other.username });
  await row.waitFor();
  await seen(row.getByText('成员', { exact: true }), '新成员的角色应是「成员」');
  const mine = page.getByRole('row').filter({ hasText: '（你）' });
  assert.equal(await mine.getByRole('button').count(), 0, '自己那行不应有操作菜单');

  await press(row.getByRole('button', { name: `${other.username} 的操作` }));
  await press(page.getByRole('menuitem', { name: '设为管理员', exact: true }));
  await row.getByText('管理员', { exact: true }).waitFor();
  const members = await api('GET', `/team/v1/spaces/${space.id}/members`, { token: me.token });
  assert.equal(members.find((m) => m.user_id === other.userId)?.role, 'admin', '服务端角色没有变成 admin');

  await press(row.getByRole('button', { name: `${other.username} 的操作` }));
  await press(page.getByRole('menuitem', { name: '移除', exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '移除', exact: true }));
  await row.waitFor({ state: 'detached' });
  const spaces = await api('GET', '/team/v1/spaces', { token: other.token });
  assert.ok(!spaces.some((s) => s.id === space.id), '被移除的人还能看到这个团队空间');
});

test(acc.case('D-206', '设置·通用改名称和任务前缀：切换器显示新名称，任务编号换成新前缀'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token: me.token, body: { title: 'acc-前缀' } });
  await openSettings(space, 'general');

  const newName = `${space.name}-x`;
  await page.getByLabel('名称', { exact: true }).fill(newName);
  await page.getByLabel('任务前缀', { exact: true }).fill('accz');
  assert.equal(await page.getByLabel('任务前缀', { exact: true }).inputValue(), 'ACCZ', '前缀没有转成大写');
  await seen(page.getByText('保存后所有任务立即换用新编号'), '改前缀时没有提示编号会立即更换');
  await press(page.getByRole('button', { name: '保存', exact: true }));

  await until(async () => (await switcher().innerText()).includes(newName), '左上角切换器没有显示新名称');
  const after = await api('GET', `/team/v1/issues/${issue.id}`, { token: me.token });
  assert.equal(after.identifier, `ACCZ-${issue.number}`, `任务编号没有换成新前缀：${after.identifier}`);
});

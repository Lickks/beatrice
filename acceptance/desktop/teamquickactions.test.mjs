// Team · 快捷操作（桌面）：D-228 设置·快捷操作的新建、归档、删除。
// 团队空间、数字员工、任务经控制面对外接口准备；收尾停掉触发的运行，删团队空间和数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, pickOption, press, seen, TEAM_MODEL, test, USER } from './desktop.mjs';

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

/** 团队空间 + 一个「整个团队空间」可调用的数字员工；收尾先删空间，再删数字员工的 AI 账号。 */
async function spaceWithEmployee() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', instructions: '只回复 OK，不做别的。' },
  });
  cleanups.push(async () => {
    await api('DELETE', `/team/v1/spaces/${space.id}`);
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  return { space, emp };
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

test(acc.case('D-228', '设置·快捷操作：新建团队操作出现在表格，模板变量被拦，归档 / 恢复 / 删除'), async () => {
  const { space, emp } = await spaceWithEmployee();
  const name = accName('qa').slice(0, 32);
  await go(page, `#/settings?space=${space.id}&team=quick-actions`);
  await press(page.getByRole('button', { name: '新建快捷操作', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建快捷操作' });
  await dialog.getByLabel('名称', { exact: true }).fill(name);
  await press(dialog.getByRole('radio', { name: '团队', exact: true }));
  await press(dialog.getByRole('radio', { name: '数字员工', exact: true }));
  await pickOption(dialog.getByLabel('目标', { exact: true }), { value: emp.id });
  const prompt = dialog.getByLabel('提示词', { exact: true });
  await prompt.fill('总结 {{issue.title}}');
  await dialog.getByText('请删除 {{issue.title}}：暂不支持模板变量。').waitFor();
  assert.ok(await dialog.getByRole('button', { name: '创建', exact: true }).isDisabled(), '带模板变量时「创建」仍可点');
  await prompt.fill('acc：请审查这个任务关联的修改。');
  await press(dialog.getByRole('button', { name: '创建', exact: true }));

  const row = page.getByRole('row').filter({ hasText: name });
  await row.waitFor();
  for (const text of [emp.name, '团队', '从未使用']) {
    await seen(row.getByText(text, { exact: true }).first(), `表格这一行缺少「${text}」`);
  }
  await press(row.getByRole('button', { name: `${name} 的操作` }));
  await press(page.getByRole('menuitem', { name: '归档', exact: true }));
  await row.getByText('已归档', { exact: true }).waitFor();
  await press(row.getByRole('button', { name: `${name} 的操作` }));
  await press(page.getByRole('menuitem', { name: '恢复', exact: true }));
  await row.getByText('已归档', { exact: true }).waitFor({ state: 'detached' });

  await press(row.getByRole('button', { name: `${name} 的操作` }));
  await press(page.getByRole('menuitem', { name: '删除', exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }));
  await row.waitFor({ state: 'detached' });
  const left = await api('GET', `/team/v1/spaces/${space.id}/quick-actions?include_archived=true`);
  assert.ok(!left.some((a) => a.name === name), '服务端还留着删掉的快捷操作');
});

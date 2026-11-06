// Team · 快捷操作（桌面）：D-228 设置·快捷操作的新建、归档、删除；D-229 任务侧栏点快捷操作、时间线卡片、评论框 / 菜单。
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

async function stopRuns(issue) {
  for (const r of await api('GET', `/team/v1/issues/${issue.id}/runs`)) {
    if (!['completed', 'failed', 'cancelled'].includes(r.status)) await api('POST', `/team/v1/runs/${r.id}/cancel`);
  }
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


/** 评论框的提及 / 快捷操作弹层在 mousedown 时就选中并关闭（保住输入框焦点），只发这一个事件。 */
async function pick(option) {
  await option.waitFor();
  await option.dispatchEvent('mousedown', { bubbles: true, button: 0 });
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

test(acc.case('D-229', '任务侧栏点快捷操作：提示已开始、时间线折叠卡片；评论框 / 菜单插入不发送'), async () => {
  const { space, emp } = await spaceWithEmployee();
  const prompt = 'acc：请只回复 OK。';
  const qa = await api('POST', `/team/v1/spaces/${space.id}/quick-actions`, {
    body: { name: accName('qa').slice(0, 32), target_type: 'employee', target_id: emp.id, prompt },
  });
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue') } });
  cleanups.push(() => stopRuns(issue));
  await go(page, `#/team/${space.id}/issues/${issue.id}`);

  const section = page.getByRole('region', { name: '快捷操作', exact: true });
  await press(section.getByRole('button', { name: qa.name }));
  await page.getByText(`${emp.name} 已开始处理`).first().waitFor();
  const card = page.getByRole('button', { name: new RegExp(`用快捷操作请 ${emp.name} 处理`) });
  await card.waitFor();
  await press(card);
  await page.getByText(prompt).first().waitFor();
  await stopRuns(issue);

  const before = (await api('GET', `/team/v1/issues/${issue.id}/comments`)).length;
  const composer = page.getByRole('textbox', { name: /^写评论/ });
  await composer.fill('');
  await composer.pressSequentially(`/${qa.name.slice(0, 8)}`);
  await pick(page.getByRole('option', { name: new RegExp(qa.name) }));
  await until(async () => {
    const value = await composer.innerText();
    return value.includes(`@${emp.name}`) && value.includes(prompt);
  }, '选中快捷操作后评论框里不是「@数字员工 + 提示词」');
  await page.waitForTimeout(1000);
  assert.equal((await api('GET', `/team/v1/issues/${issue.id}/comments`)).length, before, '只选中就发出了评论');
});

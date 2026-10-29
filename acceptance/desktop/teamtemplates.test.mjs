// Team · 追加 · 团队模板：D-430 设置里发布模板（勾员工时提示挂的 Skill、写明不进模板的东西），库里出现；
// D-431 从库里装进另一个团队空间：预览撞名改名 → 选引擎 → 安装 → 结果页跳到新员工；D-432 撤回（页内确认）后库里消失；
// D-433 新建团队空间时勾「建好后从模板安装」直接进入安装流程；D-1806 安装弹窗里模型和思考强度是具体值。
// 团队空间、数字员工、Skill、自动化、模板经控制面对外接口准备；收尾撤回模板、删空间、删数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, TEAM_MODEL, test, USER } from './desktop.mjs';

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

/** 收尾：先记下空间里的数字员工（含归档），删空间，再删它们的 AI 账号和节点数据。 */
function cleanupSpace(token, spaceId) {
  cleanups.push(async () => {
    const emps = await api('GET', `/team/v1/spaces/${spaceId}/employees?include_archived=true`, { token });
    await api('DELETE', `/team/v1/spaces/${spaceId}`, { token });
    for (const e of emps) {
      await admin('admin_operator_node_data_cleanup', { name: e.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
      await admin('admin_operator_delete', { name: e.username });
    }
  });
}

async function createSpace(token) {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  cleanupSpace(token, space.id);
  return space;
}

function withdrawLater(token, templateId) {
  cleanups.push(async () => {
    const list = await api('GET', '/team/v1/templates', { token });
    if (list.some((t) => t.id === templateId)) await api('POST', `/team/v1/templates/${templateId}/withdraw`, { token, body: {} });
  });
}

async function publish(token, spaceId, ids) {
  const name = accName('tpl');
  const tpl = await api('POST', `/team/v1/spaces/${spaceId}/templates`, {
    token,
    body: { name, description: 'acc：验收用例的模板', employee_ids: [], skill_ids: [], squad_ids: [], project_ids: [], autopilot_ids: [], goal_ids: [], ...ids },
  });
  withdrawLater(token, tpl.id);
  return tpl;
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

async function until(pred, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await pred();
    if (value) return value;
    await page.waitForTimeout(200);
  }
  assert.fail(label);
}

const card = (name) => page.getByRole('group', { name, exact: true });

test(acc.case('D-430', 'owner 在设置·团队模板里发布模板：勾员工提示挂的 Skill、写明不进模板的东西，发布后库里出现'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const skill = await api('POST', `/team/v1/spaces/${space.id}/skills`, { token: me.token, body: { name: accName('skill'), content: '# acc' } });
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    token: me.token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', skill_ids: [skill.id] },
  });
  const name = accName('tpl');

  await go(page, `#/team/${space.id}/settings?tab=templates`);
  await press(page.getByRole('button', { name: '发布为模板', exact: true }));
  const dialog = page.getByRole('dialog', { name: '发布团队模板' });
  await press(dialog.getByRole('checkbox', { name: emp.name, exact: true }));
  const hint = dialog.getByTestId('template-missing-deps');
  await seen(hint, '勾了员工但没提示它挂的 Skill');
  assert.ok((await hint.innerText()).includes(`数字员工「${emp.name}」挂了 Skill：${skill.name}`), `提示没写清员工和 Skill：${await hint.innerText()}`);
  await press(dialog.getByRole('button', { name: '一起勾上', exact: true }));
  await until(async () => (await hint.count()) === 0, '点「一起勾上」后提示还在');
  assert.ok(await dialog.getByRole('checkbox', { name: skill.name, exact: true }).isChecked(), 'Skill 没被勾上');
  await seen(dialog.getByText(/这些不会进模板：环境变量的值.*MCP 配置.*GitLab 令牌.*SSH 主机.*项目资源.*记忆/), '没写明哪些东西不进模板');

  await dialog.getByLabel('名称', { exact: true }).fill(name);
  await press(dialog.getByRole('button', { name: '发布', exact: true }));
  await dialog.waitFor({ state: 'detached' });

  const list = await api('GET', '/team/v1/templates', { token: me.token });
  const tpl = list.find((t) => t.name === name);
  assert.ok(tpl, '服务端模板库里没有刚发布的模板');
  withdrawLater(me.token, tpl.id);
  const row = card(name);
  await seen(row, '模板库里没出现刚发布的模板');
  const text = await row.innerText();
  assert.ok(text.includes('1 名数字员工') && text.includes('1 个 Skill'), `卡片没写包含的数量：${text}`);
  assert.ok(text.includes(`来自「${space.name}」`), `卡片没写来源团队空间：${text}`);
});

test(acc.case('D-431', '从模板库装进另一个团队空间：撞名改名、选 Codex、安装后结果页能跳到新员工，自动化是暂停的'), async () => {
  const me = await login(USER, PASSWORD);
  const source = await createSpace(me.token);
  const emp = await api('POST', `/team/v1/spaces/${source.id}/employees`, {
    token: me.token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  const ap = await api('POST', `/team/v1/spaces/${source.id}/autopilots`, {
    token: me.token,
    body: { title: accName('ap'), description: 'acc：验收用例，什么都不用做。', assignee_type: 'employee', assignee_id: emp.id, execution_mode: 'run_only' },
  });
  const tpl = await publish(me.token, source.id, { employee_ids: [emp.id], autopilot_ids: [ap.id] });
  const target = await createSpace(me.token);
  // 目标空间里先有一名同名数字员工，安装时就会撞名
  await api('POST', `/team/v1/spaces/${target.id}/employees`, { token: me.token, body: { name: emp.name, engine: 'claude', model: TEAM_MODEL, access: 'space' } });
  const newName = accName('emp-new');

  await go(page, `#/team/${target.id}/settings?tab=templates`);
  await press(card(tpl.name).getByRole('button', { name: '安装', exact: true }));
  const dialog = page.getByRole('dialog', { name: `安装「${tpl.name}」` });
  const rename = dialog.getByLabel(`「${emp.name}」改名为`, { exact: true });
  await seen(rename, '撞名的数字员工没有改名框', 15_000);
  await seen(dialog.getByText('已有同名', { exact: true }), '撞名那行没写「已有同名」');
  await seen(dialog.getByText(ap.title, { exact: true }), '预览里没列出自动化');
  const suggested = await rename.inputValue();
  assert.ok(suggested.trim() && suggested !== emp.name, `改名框里不是建议名：${suggested}`);

  const submit = dialog.getByRole('button', { name: '安装', exact: true });
  await rename.fill(emp.name);
  await seen(dialog.getByText('和现有的重名，换一个', { exact: true }), '改回原名没提示重名');
  assert.ok(await submit.isDisabled(), '名称还撞着时「安装」能点');
  await rename.fill(newName);
  await press(dialog.getByRole('radio', { name: 'Codex', exact: true }));
  await seen(dialog.getByRole('button', { name: /^模型[:：]/ }), '没有模型选择');
  await press(submit);

  const done = page.getByRole('dialog', { name: '安装完成' });
  await seen(done, '安装后没有显示结果', 30_000);
  await seen(done.getByText(/自动化已暂停/), '结果页没提示自动化已暂停');
  await seen(done.getByText(/环境变量/), '结果页没提示补填环境变量');
  await press(done.getByRole('button', { name: `打开「${newName}」`, exact: true }));
  const hash = await until(async () => {
    const h = await page.evaluate(() => location.hash);
    return /#\/team\/[^/]+\/employees\/[^/?]+/.test(h) && h;
  }, '点「打开」没进到新员工详情');
  const id = decodeURIComponent(hash.split('/')[4]);
  await seen(page.getByRole('heading', { name: newName, level: 2 }), '详情标题不是新名字');

  const created = await api('GET', `/team/v1/employees/${id}`, { token: me.token });
  assert.equal(created.space_id, target.id);
  assert.equal(created.engine, 'codex');
  assert.equal(created.owner_id, me.userId);
  const aps = await api('GET', `/team/v1/spaces/${target.id}/autopilots`, { token: me.token });
  const installed = aps.find((a) => a.title === ap.title);
  assert.ok(installed, '目标空间没有装上自动化');
  assert.equal(installed.status, 'paused', '装上的自动化不是暂停的');
});

test(acc.case('D-432', '撤回自己发布的模板：页内确认，取消不动，确认后库里消失'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    token: me.token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  const tpl = await publish(me.token, space.id, { employee_ids: [emp.id] });

  await go(page, `#/team/${space.id}/settings?tab=templates`);
  const row = card(tpl.name);
  await seen(row, '模板库里没有这个模板');
  await press(row.getByRole('button', { name: '撤回', exact: true }));
  const confirm = page.getByRole('alertdialog');
  await seen(confirm.getByText(`撤回「${tpl.name}」？`), '确认框没问撤回哪个模板');
  await press(confirm.getByRole('button', { name: '取消', exact: true }));
  await confirm.waitFor({ state: 'detached' });
  assert.equal(await row.count(), 1, '点「取消」后卡片没了');

  await press(row.getByRole('button', { name: '撤回', exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '撤回', exact: true }));
  await until(async () => (await row.count()) === 0, '撤回后卡片还在模板库里');
  const list = await api('GET', '/team/v1/templates', { token: me.token });
  assert.ok(!list.some((t) => t.id === tpl.id), '服务端模板库里还有撤回的模板');
});

test(acc.case('D-433', '新建团队空间时勾「建好后从模板安装」，建好直接进入安装流程'), async () => {
  const me = await login(USER, PASSWORD);
  const source = await createSpace(me.token);
  const emp = await api('POST', `/team/v1/spaces/${source.id}/employees`, {
    token: me.token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  const tpl = await publish(me.token, source.id, { employee_ids: [emp.id] });
  const name = accName('team');

  await go(page, '#/cc-agent');
  await press(page.getByRole('button', { name: '切换模式', exact: true }));
  await press(page.getByRole('menuitem', { name: '新建团队空间', exact: true }));
  const create = page.getByRole('dialog', { name: '新建团队空间' });
  await create.getByLabel('名称', { exact: true }).fill(name);
  await press(create.getByRole('checkbox', { name: /建好后从模板安装/ }));
  await press(create.getByRole('button', { name: '创建', exact: true }));

  const hash = await until(async () => {
    const h = await page.evaluate(() => location.hash);
    return /^#\/team\/[^/]+\/settings\?.*tab=templates/.test(h) && h;
  }, '建好后没进到新空间的设置·团队模板', 15_000);
  cleanupSpace(me.token, decodeURIComponent(hash.split('/')[2]));
  const pick = page.getByRole('dialog', { name: '从模板安装' });
  await seen(pick, '没有直接弹出「从模板安装」');
  await press(pick.getByRole('group', { name: tpl.name, exact: true }).getByRole('button', { name: '选这个', exact: true }));
  const dialog = page.getByRole('dialog', { name: `安装「${tpl.name}」` });
  await seen(dialog.getByText(emp.name, { exact: true }), '选了模板后预览里没有它的数字员工', 15_000);
  await seen(dialog.getByRole('radio', { name: 'Codex', exact: true }), '安装弹窗里没有引擎选择');
});

test(acc.case('D-1806', '装模板的弹窗里模型和思考强度已经是具体值，装出来的员工用的就是它们'), async () => {
  const me = await login(USER, PASSWORD);
  const source = await createSpace(me.token);
  const emp = await api('POST', `/team/v1/spaces/${source.id}/employees`, {
    token: me.token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  const tpl = await publish(me.token, source.id, { employee_ids: [emp.id] });
  const target = await createSpace(me.token);
  const newName = accName('emp-new');

  await go(page, `#/team/${target.id}/settings?tab=templates`);
  await press(card(tpl.name).getByRole('button', { name: '安装', exact: true }));
  const dialog = page.getByRole('dialog', { name: `安装「${tpl.name}」` });
  const rename = dialog.getByLabel(`「${emp.name}」改名为`, { exact: true });
  await seen(rename, '员工没有改名框', 15_000);
  await rename.fill(newName);
  const effort = dialog.getByRole('radiogroup', { name: '思考强度', exact: true });
  await seen(effort, '安装弹窗里没有思考强度');
  assert.doesNotMatch(await dialog.getByRole('button', { name: /^模型[:：]/ }).innerText(), /引擎默认/, '安装弹窗的模型还写着「引擎默认」');
  assert.equal(await effort.locator('[role="radio"][aria-checked="true"]').count(), 1, '安装弹窗的思考强度没有选中推荐档');
  await press(dialog.getByRole('button', { name: '安装', exact: true }));
  const done = page.getByRole('dialog', { name: '安装完成' });
  await seen(done, '安装后没有显示结果', 30_000);
  await press(done.getByRole('button', { name: `打开「${newName}」`, exact: true }));
  const hash = await until(async () => {
    const h = await page.evaluate(() => location.hash);
    return /#\/team\/[^/]+\/employees\/[^/?]+/.test(h) && h;
  }, '点「打开」没进到新员工详情');
  const created = await api('GET', `/team/v1/employees/${decodeURIComponent(hash.split('/')[4])}`, { token: me.token });
  assert.ok(created.model, '装出来的员工模型是空的');
  assert.ok(created.effort, '装出来的员工思考强度是空的');
});

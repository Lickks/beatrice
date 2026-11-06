// Team · 追加 · 团队模板：D-430 设置里发布模板（勾员工时提示挂的 Skill、写明不进模板的东西），库里出现；
// D-431 从库里点开模板、在详情里「装进本空间」：预览撞名改名 → 选引擎 → 安装 → 结果页跳到新员工；D-432 在详情里撤回（页内确认）后库里消失；
// D-1806 安装弹窗里模型和思考强度是具体值；D-2011 点开模板，详情里逐类列出员工、Skill、自动化；
// D-2018 从数字员工页「从模板安装」挑着装（同名 Skill 接上已有的、不装的项带走离不开它的、当场填环境变量）；
// D-2019 设置里「本空间装过的模板」看到有新版本、撤销安装；D-2020 来源空间里给模板发布新版本。
// （新建团队空间时从模板创建见 teamnewspace 的 D-2008、D-2021）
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

/** 模板库里的一行（点了从右侧滑出详情） */
const card = (name) => page.getByRole('button', { name, exact: true });

/** 点开模板库里的一行，返回右侧的详情抽屉 */
async function openTemplate(name) {
  await press(card(name));
  const drawer = page.getByRole('dialog', { name, exact: true });
  await seen(drawer, `点「${name}」没滑出模板详情`);
  return drawer;
}

test(acc.case('D-430', 'owner 在设置·团队模板里发布模板：勾员工提示挂的 Skill、写明不进模板的东西，发布后库里出现'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const skill = await api('POST', `/team/v1/spaces/${space.id}/skills`, { token: me.token, body: { name: accName('skill'), content: '# acc' } });
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    token: me.token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', skill_ids: [skill.id] },
  });
  const name = accName('tpl');

  await go(page, `#/settings?space=${space.id}&team=templates`);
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
  assert.ok(text.includes('1 名数字员工') && text.includes('1 个 Skill'), `模板行没写包含的数量：${text}`);
  assert.ok(text.includes(`来自「${space.name}」`), `模板行没写来源团队空间：${text}`);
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

  await go(page, `#/settings?space=${target.id}&team=templates`);
  await press((await openTemplate(tpl.name)).getByRole('button', { name: '装进本空间', exact: true }));
  const dialog = page.getByRole('dialog', { name: `安装「${tpl.name}」` });
  const rename = dialog.getByLabel(`「${emp.name}」改名为`, { exact: true });
  await seen(rename, '撞名的数字员工没有改名框', 15_000);
  await seen(dialog.getByText('已有同名', { exact: true }), '撞名那行没写「已有同名」');
  await seen(dialog.getByText(ap.title, { exact: true }), '预览里没列出自动化');
  const suggested = await rename.inputValue();
  assert.ok(suggested.trim() && suggested !== emp.name, `改名框里不是建议名：${suggested}`);

  const submit = dialog.getByRole('button', { name: '安装 2 项', exact: true });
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

  await go(page, `#/settings?space=${space.id}&team=templates`);
  const row = card(tpl.name);
  await seen(row, '模板库里没有这个模板');
  const drawer = await openTemplate(tpl.name);
  await press(drawer.getByRole('button', { name: '撤回', exact: true }));
  const confirm = page.getByRole('alertdialog');
  await seen(confirm.getByText(`撤回「${tpl.name}」？`), '确认框没问撤回哪个模板');
  await press(confirm.getByRole('button', { name: '取消', exact: true }));
  await confirm.waitFor({ state: 'detached' });
  assert.equal(await row.count(), 1, '点「取消」后模板没了');

  await press(drawer.getByRole('button', { name: '撤回', exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '撤回', exact: true }));
  await drawer.waitFor({ state: 'detached' });
  await until(async () => (await row.count()) === 0, '撤回后模板还在模板库里');
  const list = await api('GET', '/team/v1/templates', { token: me.token });
  assert.ok(!list.some((t) => t.id === tpl.id), '服务端模板库里还有撤回的模板');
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

  await go(page, `#/settings?space=${target.id}&team=templates`);
  await press((await openTemplate(tpl.name)).getByRole('button', { name: '装进本空间', exact: true }));
  const dialog = page.getByRole('dialog', { name: `安装「${tpl.name}」` });
  const rename = dialog.getByLabel(`「${emp.name}」改名为`, { exact: true });
  await seen(rename, '员工没有改名框', 15_000);
  await rename.fill(newName);
  const effort = dialog.getByRole('radiogroup', { name: '思考强度', exact: true });
  await seen(effort, '安装弹窗里没有思考强度');
  assert.doesNotMatch(await dialog.getByRole('button', { name: /^模型[:：]/ }).innerText(), /引擎默认/, '安装弹窗的模型还写着「引擎默认」');
  assert.equal(await effort.locator('[role="radio"][aria-checked="true"]').count(), 1, '安装弹窗的思考强度没有选中推荐档');
  await press(dialog.getByRole('button', { name: /^安装 \d+ 项$/ }));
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

test(acc.case('D-2011', '模板库里点开模板，详情逐类列出里面的数字员工（带挂的 Skill）、Skill 和自动化，自动化标明装好后先暂停'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const skill = await api('POST', `/team/v1/spaces/${space.id}/skills`, { token: me.token, body: { name: accName('skill'), description: 'acc：验收用例的 Skill', content: '# acc' } });
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    token: me.token, body: { name: accName('emp'), description: 'acc：验收用例的员工', engine: 'claude', model: TEAM_MODEL, access: 'space', skill_ids: [skill.id] },
  });
  const ap = await api('POST', `/team/v1/spaces/${space.id}/autopilots`, {
    token: me.token,
    body: { title: accName('ap'), description: 'acc：验收用例，什么都不用做。', assignee_type: 'employee', assignee_id: emp.id, execution_mode: 'run_only' },
  });
  const tpl = await publish(me.token, space.id, { employee_ids: [emp.id], skill_ids: [skill.id], autopilot_ids: [ap.id] });

  await go(page, `#/settings?space=${space.id}&team=templates`);
  const drawer = await openTemplate(tpl.name);
  await seen(drawer.getByRole('heading', { name: tpl.name, exact: true }), '详情顶部没有模板名');
  const employees = drawer.getByRole('region', { name: '数字员工', exact: true });
  await seen(employees.getByText(emp.name, { exact: true }), '详情里没列出模板里的数字员工', 15_000);
  await seen(employees.getByText(skill.name, { exact: true }), '员工那一项没写它挂的 Skill');
  const skills = drawer.getByRole('region', { name: 'Skill', exact: true });
  await seen(skills.getByText(skill.name, { exact: true }), '详情里没列出 Skill');
  const autopilots = drawer.getByRole('region', { name: '自动化', exact: true });
  await seen(autopilots.getByText(ap.title, { exact: true }), '详情里没列出自动化');
  await seen(autopilots.getByText('装好后先暂停', { exact: true }), '自动化没标明装好后先暂停');
  await press(drawer.getByRole('button', { name: '关闭', exact: true }));
  await drawer.waitFor({ state: 'detached' });
});

/** 安装弹窗里一项的「怎么装」下拉：选一个选项 */
async function chooseAction(dialog, itemName, option) {
  await press(dialog.getByRole('combobox', { name: `「${itemName}」怎么装`, exact: true }));
  await press(page.getByRole('option', { name: option, exact: true }));
}

test(acc.case('D-2018', '数字员工页「从模板安装」挑着装：同名 Skill 接上已有的，员工不装时小队跟着不装，装回来、填环境变量后安装'), async () => {
  const me = await login(USER, PASSWORD);
  const source = await createSpace(me.token);
  const skillName = accName('skill');
  const skill = await api('POST', `/team/v1/spaces/${source.id}/skills`, { token: me.token, body: { name: skillName, content: '# acc' } });
  const emp = await api('POST', `/team/v1/spaces/${source.id}/employees`, {
    token: me.token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', skill_ids: [skill.id], custom_env: { ACC_TOKEN: 'acc-source' } },
  });
  const squad = await api('POST', `/team/v1/spaces/${source.id}/squads`, { token: me.token, body: { name: accName('squad'), leader_id: emp.id } });
  const tpl = await publish(me.token, source.id, { skill_ids: [skill.id], employee_ids: [emp.id], squad_ids: [squad.id] });
  const target = await createSpace(me.token);
  const mine = await api('POST', `/team/v1/spaces/${target.id}/skills`, { token: me.token, body: { name: skillName, content: '# mine' } });

  await go(page, `#/team/${target.id}/employees`);
  await press(page.getByRole('button', { name: '从模板安装', exact: true }));
  const picker = page.getByRole('dialog', { name: '从模板安装' });
  await press(picker.getByRole('group', { name: tpl.name, exact: true }).getByRole('button', { name: '选这个', exact: true }));
  const dialog = page.getByRole('dialog', { name: `安装「${tpl.name}」` });
  const skillAction = dialog.getByRole('combobox', { name: `「${skillName}」怎么装`, exact: true });
  await seen(skillAction, '预览里没有 Skill 那一项', 15_000);
  assert.ok((await skillAction.innerText()).includes(`用已有的「${skillName}」`), `同名 Skill 默认没接上已有的：${await skillAction.innerText()}`);

  await chooseAction(dialog, emp.name, '不装');
  const squadAction = dialog.getByRole('combobox', { name: `「${squad.name}」怎么装`, exact: true });
  await until(async () => (await squadAction.innerText()).includes('不装'), '员工不装后小队没跟着不装');
  await seen(dialog.getByText(`离不开的「${emp.name}」不装，它也装不了`, { exact: true }), '小队那行没写为什么不装');
  await chooseAction(dialog, squad.name, '新建');
  await until(async () => (await dialog.getByRole('combobox', { name: `「${emp.name}」怎么装`, exact: true }).innerText()).includes('新建'),
    '小队改回新建后队长没跟着装回来');
  await dialog.getByLabel(`「${emp.name}」的 ACC_TOKEN`, { exact: true }).fill('acc-filled');
  await press(dialog.getByRole('button', { name: '安装 2 项', exact: true }));
  const done = page.getByRole('dialog', { name: '安装完成' });
  await seen(done, '安装后没有显示结果', 30_000);
  await seen(done.getByText(/本空间装过的模板/), '结果页没提示去哪儿撤销');

  const skills = (await api('GET', `/team/v1/spaces/${target.id}/skills`, { token: me.token })).filter((x) => x.name === skillName);
  assert.deepEqual(skills.map((x) => x.id), [mine.id], '同名 Skill 又多建了一个');
  const emps = await api('GET', `/team/v1/spaces/${target.id}/employees`, { token: me.token });
  const created = emps.find((e) => e.name === emp.name);
  assert.ok(created, '目标空间没装上数字员工');
  const env = await api('GET', `/team/v1/employees/${created.id}/env`, { token: me.token });
  assert.deepEqual(env.env, { ACC_TOKEN: 'acc-filled' }, '环境变量不是安装时填的值');
  const full = await api('GET', `/team/v1/employees/${created.id}`, { token: me.token });
  assert.deepEqual(full.skills.map((x) => x.id), [mine.id], '新员工挂的不是本空间已有的 Skill');
});

test(acc.case('D-2019', '设置·团队模板「本空间装过的模板」：有新版本时标出来，撤销后这一行标已撤销、装进来的划掉'), async () => {
  const me = await login(USER, PASSWORD);
  const source = await createSpace(me.token);
  const emp = await api('POST', `/team/v1/spaces/${source.id}/employees`, {
    token: me.token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  const project = await api('POST', `/team/v1/spaces/${source.id}/projects`, { token: me.token, body: { title: accName('proj') } });
  const tpl = await publish(me.token, source.id, { employee_ids: [emp.id] });
  const target = await createSpace(me.token);
  const pv = await api('POST', `/team/v1/templates/${tpl.id}/preview`, { token: me.token, body: { space_id: target.id } });
  const items = Object.fromEntries(pv.items.map((i) => [i.key, { action: 'create', name: i.new_name, engine: 'claude', model: TEAM_MODEL, effort: '', env: {} }]));
  const out = await api('POST', `/team/v1/templates/${tpl.id}/install`, { token: me.token, body: { space_id: target.id, items } });
  await api('POST', `/team/v1/templates/${tpl.id}/versions`, {
    token: me.token, body: { name: tpl.name, description: 'v2', employee_ids: [emp.id], project_ids: [project.id] },
  });

  await go(page, `#/settings?space=${target.id}&team=templates`);
  const row = page.getByTestId('template-install-row').filter({ hasText: tpl.name });
  await seen(row, '「本空间装过的模板」里没有这次安装', 15_000);
  const text = await row.innerText();
  assert.ok(text.includes('第 1 版') && text.includes('有新版本：第 2 版'), `这一行没写装的版本和新版本：${text}`);
  await seen(row.getByText(emp.name, { exact: true }), '这一行没列出装进来的数字员工');

  await press(row.getByRole('button', { name: '撤销', exact: true }));
  const confirm = page.getByRole('alertdialog');
  await seen(confirm.getByText(`撤销「${tpl.name}」的这次安装？`), '确认框没问撤销哪次安装');
  await press(confirm.getByRole('button', { name: '撤销', exact: true }));
  await seen(row.getByText('已撤销', { exact: true }), '撤销后这一行没标已撤销', 60_000);
  const chip = row.getByText(emp.name, { exact: true }).locator('xpath=..');
  assert.match(await chip.getAttribute('class'), /line-through/, '撤销后装进来的员工没划掉');
  assert.equal(await row.getByRole('button', { name: '撤销', exact: true }).count(), 0, '撤销过的还能再撤销');
  const records = await api('GET', `/team/v1/spaces/${target.id}/template-installs`, { token: me.token });
  assert.equal(records.find((r) => r.id === out.install_id)?.status, 'undone', '服务端安装记录不是已撤销');
  const emps = await api('GET', `/team/v1/spaces/${target.id}/employees?include_archived=true`, { token: me.token });
  assert.ok(!emps.some((e) => e.id === out.created.employees[0].id), '撤销后装进来的数字员工还在');
  // 撤销时节点上已经删了，收尾再删它的 AI 账号
  cleanups.push(() => admin('admin_operator_delete', { name: out.created.employees[0].username }));
});

test(acc.case('D-2020', '来源空间里点开自己发布的模板「发布新版本」：名称预填、原来勾的已勾上，多勾一项发布后服务端是第 2 版'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    token: me.token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { token: me.token, body: { title: accName('proj') } });
  const tpl = await publish(me.token, space.id, { employee_ids: [emp.id] });

  await go(page, `#/settings?space=${space.id}&team=templates`);
  const drawer = await openTemplate(tpl.name);
  await press(drawer.getByRole('button', { name: '发布新版本', exact: true }));
  const dialog = page.getByRole('dialog', { name: `发布「${tpl.name}」的新版本` });
  await seen(dialog, '没打开发布新版本的弹窗');
  await until(async () => (await dialog.getByLabel('名称', { exact: true }).inputValue()) === tpl.name, '名称没预填成模板名', 15_000);
  await until(() => dialog.getByRole('checkbox', { name: emp.name, exact: true }).isChecked(), '原来勾的数字员工没预先勾上', 15_000);
  await press(dialog.getByRole('checkbox', { name: project.title, exact: true }));
  await press(dialog.getByRole('button', { name: '发布新版本', exact: true }));
  await dialog.waitFor({ state: 'detached' });

  const got = await api('GET', `/team/v1/templates/${tpl.id}`, { token: me.token });
  assert.equal(got.version, 2, '服务端模板不是第 2 版');
  assert.deepEqual([got.summary.employees, got.summary.projects], [1, 1], '新版本里没有员工和新勾的项目');
});

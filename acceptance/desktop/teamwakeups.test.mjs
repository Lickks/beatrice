// Team · 事件唤醒：D-236 任务侧栏「唤醒」区新建、关闭、历史；设置·唤醒的默认开关。D-258 标题旁 chip 显示子任务完成的系统规则。
// D-2094 唤醒、快捷操作里的选人框和任务负责人同款（头像、搜索、分组）。
// D-2256 任务列表 / 看板上的等待小标：等的是我本人时写青色「等你回复」，等任意人时写「等回复」。
// 团队空间、数字员工、任务经控制面对外接口准备，收尾经接口删空间、删数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, pickOption, press, TEAM_MODEL, test, USER } from './desktop.mjs';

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
    if (await pred()) return;
    await page.waitForTimeout(200);
  }
  assert.fail(label);
}

test(acc.case('D-236', '任务侧栏「唤醒」：新建 1 小时后唤醒、关掉后进历史；设置·唤醒关掉默认开关'), async () => {
  const me = await login(USER, PASSWORD);
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token: me.token, body: { name, slug: name } });
  const emps = [];
  cleanups.push(async () => {
    await api('DELETE', `/team/v1/spaces/${space.id}`, { token: me.token });
    for (const e of emps) {
      await admin('admin_operator_node_data_cleanup', { name: e.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
      await admin('admin_operator_delete', { name: e.username });
    }
  });
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    token: me.token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  emps.push(emp);
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token: me.token, body: { title: accName('wake-issue') } });

  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  const section = page.getByRole('region', { name: '唤醒', exact: true });
  await section.waitFor();
  await press(section.getByRole('button', { name: '新建唤醒', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建唤醒' });
  await pickOption(dialog.getByLabel('当', { exact: true }), { value: 'at' });
  await pickOption(dialog.getByLabel('时间', { exact: true }), { value: '1h' });
  await pickOption(dialog.getByLabel('唤醒', { exact: true }), { value: emp.id });
  await dialog.getByLabel('唤醒后要做什么', { exact: true }).fill('acc-看看仿真跑完没有');
  await dialog.getByText('唤醒后的运行将代表你执行').waitFor();
  await press(dialog.getByRole('button', { name: '创建', exact: true }));
  await dialog.waitFor({ state: 'detached' });

  const rows = section.getByTestId('wakeup-row');
  await until(async () => (await rows.count()) === 1, '新建后侧栏没有出现这条唤醒');
  const text = await rows.first().innerText();
  assert.ok(text.includes(`唤醒 ${emp.name}`) && text.includes('等待指定时间'), `行上没写目标和状态：${text}`);
  const saved = await api('GET', `/team/v1/issues/${issue.id}/wakeups`, { token: me.token });
  assert.equal(saved.length, 1);
  assert.equal(saved[0].kind, 'at');
  assert.equal(saved[0].instruction, 'acc-看看仿真跑完没有');

  await press(rows.first().getByRole('switch'));
  await until(async () => (await rows.count()) === 0, '关掉后这条还在当前列表里');
  await press(section.getByRole('button', { name: /^历史唤醒 1/ }));
  await until(async () => (await rows.count()) === 1 && (await rows.first().innerText()).includes('已关闭'), '历史里看不到「已关闭」的这条');

  await go(page, `#/settings?space=${space.id}&team=wakeups`);
  const toggle = page.getByRole('switch', { name: '子任务结束时唤醒负责人', exact: true });
  await until(async () => (await toggle.getAttribute('aria-checked')) === 'true' && (await toggle.isEnabled()), '默认开关没就绪');
  await press(toggle);
  await until(async () => (await toggle.getAttribute('aria-checked')) === 'false', '默认开关没关掉');
  const detail = await api('GET', `/team/v1/spaces/${space.id}`, { token: me.token });
  assert.equal(detail.settings.system_wakeup_child_done, false);
});

test(acc.case('D-2094', '唤醒、快捷操作里的选人框和任务负责人同款：带搜索、有头像、按成员 / 数字员工分组'), async () => {
  const me = await login(USER, PASSWORD);
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token: me.token, body: { name, slug: name } });
  const emps = [];
  cleanups.push(async () => {
    await api('DELETE', `/team/v1/spaces/${space.id}`, { token: me.token });
    for (const e of emps) {
      await admin('admin_operator_node_data_cleanup', { name: e.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
      await admin('admin_operator_delete', { name: e.username });
    }
  });
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    token: me.token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  emps.push(emp);
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token: me.token, body: { title: accName('pick-issue') } });

  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  const section = page.getByRole('region', { name: '唤醒', exact: true });
  await section.waitFor();
  await press(section.getByRole('button', { name: '新建唤醒', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建唤醒' });
  const when = dialog.getByLabel('当', { exact: true });
  const wake = dialog.getByLabel('唤醒', { exact: true });
  const shape = (el) => el.evaluate((n) => {
    const st = getComputedStyle(n);
    return { height: n.getBoundingClientRect().height, radius: st.borderTopLeftRadius, font: st.fontSize };
  });
  assert.deepEqual(await shape(wake), await shape(when), '「唤醒」框和旁边「当」的高度 / 圆角 / 字号不一样');

  await press(wake);
  const wakeList = page.getByRole('listbox', { name: '唤醒' });
  await wakeList.waitFor();
  const search = wakeList.locator('xpath=..').getByPlaceholder('搜索…', { exact: true });
  await search.waitFor();
  const empRow = wakeList.locator(`[role="option"][data-value="${emp.id}"]`);
  await empRow.locator('[data-avatar]').waitFor();
  await search.fill(emp.name.slice(-6));
  await empRow.waitFor();
  await search.fill('zz-acc-没有这个人');
  await wakeList.getByText('没有匹配项', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await wakeList.waitFor({ state: 'detached' });

  await pickOption(when, { value: 'reply' });
  await press(dialog.getByLabel('来自', { exact: true }));
  const fromList = page.getByRole('listbox', { name: '来自' });
  await fromList.waitFor();
  const text = await fromList.innerText();
  assert.ok(text.indexOf('成员') >= 0 && text.indexOf('数字员工') > text.indexOf('成员'), `「来自」没按成员 / 数字员工分组：${text}`);
  await fromList.locator(`[role="option"][data-value="member:${me.userId}"] [data-avatar]`).waitFor();
  await page.keyboard.press('Escape');
  await fromList.waitFor({ state: 'detached' });
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });

  await go(page, `#/settings?space=${space.id}&team=quick-actions`);
  await press(page.getByRole('button', { name: '新建快捷操作', exact: true }));
  const qa = page.getByRole('dialog', { name: '新建快捷操作' });
  const target = qa.getByLabel('目标', { exact: true });
  await press(target);
  const targetList = page.getByRole('listbox', { name: '目标' });
  await targetList.waitFor();
  await targetList.locator('xpath=..').getByPlaceholder('搜索…', { exact: true }).waitFor();
  await press(targetList.locator(`[role="option"][data-value="${emp.id}"]`));
  await targetList.waitFor({ state: 'detached' });
  await target.locator('[data-avatar]').waitFor();
  assert.ok((await target.innerText()).includes(emp.name), '选中后「目标」框里没显示这个数字员工');
  await press(qa.getByRole('button', { name: '取消', exact: true }));
  await qa.waitFor({ state: 'detached' });
});

test(acc.case('D-258', '父任务标题旁写着负责人在等第几阶段完成；在任务上关掉系统规则后不再显示'), async () => {
  const me = await login(USER, PASSWORD);
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token: me.token, body: { name, slug: name } });
  const emps = [];
  cleanups.push(async () => {
    await api('DELETE', `/team/v1/spaces/${space.id}`, { token: me.token });
    for (const e of emps) {
      await admin('admin_operator_node_data_cleanup', { name: e.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
      await admin('admin_operator_delete', { name: e.username });
    }
  });
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    token: me.token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  emps.push(emp);
  const issues = `/team/v1/spaces/${space.id}/issues`;
  const parent = await api('POST', issues, {
    token: me.token, body: { title: accName('parent'), assignee_type: 'employee', assignee_id: emp.id, suppress_run: true },
  });
  for (const stage of [1, 2]) {
    await api('POST', issues, { token: me.token, body: { title: accName(`child-${stage}`), parent_id: parent.id, stage } });
  }

  await go(page, `#/team/${space.id}/issues/${parent.id}`);
  const chip = page.getByTestId('wakeup-header-chip');
  await chip.waitFor();
  await until(async () => (await chip.innerText()).includes(`${emp.name} 在等第 1 阶段完成`), '标题旁没写「在等第 1 阶段完成」');

  await api('PUT', `/team/v1/issues/${parent.id}/system-wakeups/child_done`, { token: me.token, body: { enabled: false } });
  await until(async () => (await chip.count()) === 0, '关掉系统规则后标题旁的 chip 还在');
});

test(acc.case('D-2256', '任务上挂着「等 marcus 回复」的唤醒规则 → 列表 / 看板上的等待小标写「等你回复」、带 data-awaiting-me；换成等任意人回复 → 写「等回复」、不带'), async () => {
  const me = await login(USER, PASSWORD);
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token: me.token, body: { name, slug: name } });
  const emps = [];
  cleanups.push(async () => {
    await api('DELETE', `/team/v1/spaces/${space.id}`, { token: me.token });
    for (const e of emps) {
      await admin('admin_operator_node_data_cleanup', { name: e.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
      await admin('admin_operator_delete', { name: e.username });
    }
  });
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    token: me.token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  emps.push(emp);
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token: me.token, body: { title: accName('wait-me') } });
  const wakeups = `/team/v1/issues/${issue.id}/wakeups`;
  const waitFor = (actor) => api('POST', wakeups, {
    token: me.token,
    body: { employee_id: emp.id, instruction: 'acc-看到回复再继续', event_types: ['comment.created'], mode: 'once', ...actor },
  });
  const mine = await waitFor({ filter_actor_type: 'member', filter_actor_id: me.userId });

  await go(page, `#/team/${space.id}/issues`);
  const cue = page.locator(`[data-issue-id="${issue.id}"]`).first().getByTestId('wakeup-cue');
  await cue.waitFor();
  await until(async () => (await cue.textContent())?.trim() === '等你回复', `等的是我本人却没写「等你回复」：${await cue.textContent()}`);
  assert.equal(await cue.getAttribute('data-awaiting-me'), 'true', '等你回复的小标没带 data-awaiting-me');

  await api('DELETE', `${wakeups}/${mine.id}`, { token: me.token });
  await waitFor({});
  await until(async () => (await cue.textContent())?.trim() === '等回复', `等任意人回复却没写「等回复」：${await cue.textContent()}`);
  assert.equal(await cue.getAttribute('data-awaiting-me'), null, '等任意人回复也带了 data-awaiting-me');
});

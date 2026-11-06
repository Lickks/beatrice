// Team · 复制到另一个团队空间（ADR-0026 第 10 条）：D-2118 员工详情和小队详情「⋯」里的「复制到团队空间…」。
// 两个团队空间、数字员工和小队经控制面 /team/v1 对外接口准备，收尾删空间、删建出来的数字员工账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, TEAM_MODEL, test, USER } from './desktop.mjs';

let page;
let token = '';
const cleanups = [];

async function api(method, path, body) {
  const res = await fetch(`${CP_URL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error(`${method} ${path} 失败: ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
  return json.result;
}

async function newSpace() {
  const name = accName('copyspace');
  const space = await api('POST', '/team/v1/spaces', { name, slug: name });
  cleanups.push(async () => {
    const emps = await api('GET', `/team/v1/spaces/${space.id}/employees`);
    await api('DELETE', `/team/v1/spaces/${space.id}`);
    for (const e of emps) await admin('admin_operator_delete', { name: e.username });
  });
  return space;
}

before(async () => {
  token = String((await api('POST', '/auth/login', { username: USER, password: PASSWORD })).node_token);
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

async function until(pred, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await page.waitForTimeout(300);
  }
  assert.fail(label);
}

async function copyVia(menuButton, target) {
  await press(menuButton);
  await press(page.getByRole('menuitem', { name: '复制到团队空间…', exact: true }));
  const dialog = page.getByRole('dialog').last();
  await press(dialog.getByRole('combobox', { name: '目标团队空间', exact: true }));
  await press(page.getByRole('option', { name: target.name, exact: true }));
  await press(dialog.getByRole('button', { name: '复制', exact: true }));
  await dialog.waitFor({ state: 'detached' });
}

test(acc.case('D-2118', '员工详情和小队详情「⋯」里「复制到团队空间…」：选另一个空间确认后，那里出现同名员工和同名小队'), async () => {
  const a = await newSpace();
  const b = await newSpace();
  const emp = await api('POST', `/team/v1/spaces/${a.id}/employees`, {
    name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', instructions: 'acc',
  });
  await go(page, `#/team/${a.id}/employees/${emp.id}`);
  await copyVia(page.getByRole('button', { name: '更多操作', exact: true }).first(), b);
  await until(async () => (await api('GET', `/team/v1/spaces/${b.id}/employees`)).some((e) => e.name === emp.name),
    '另一个空间里没出现复制的员工');

  const squad = await api('POST', `/team/v1/spaces/${a.id}/squads`, { name: accName('squad'), leader_id: emp.id });
  await go(page, `#/team/${a.id}/squads/${squad.id}`);
  await copyVia(page.getByRole('button', { name: '小队操作', exact: true }), b);
  await until(async () => (await api('GET', `/team/v1/spaces/${b.id}/squads`)).some((s) => s.name === squad.name),
    '另一个空间里没出现复制的小队');
});

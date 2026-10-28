// Team · Skill 版本史（ADR-0026 第 29 项）：D-420 历史版本弹窗、和当前比、页面内确认后恢复为新版本；
// D-421 保存时别人刚改过 → 提示「已是第 N 版」、重新载入；D-422 执行记录里写着运行用的 Skill 版本（周档，真跑运行）。
// 团队空间、数字员工、skill、任务经控制面对外接口准备，收尾经接口删团队空间（skill 随空间删）和数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, TEAM_MODEL, test, USER, WEEKLY } from './desktop.mjs';

let page;
let me;
const cleanups = [];
const weekly = { skip: !WEEKLY && '每周档' };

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

async function login() {
  const r = await api('POST', '/auth/login', { token: null, body: { username: USER, password: PASSWORD } });
  return { token: String(r.node_token), userId: String(r.user.id) };
}

async function createSpace() {
  const name = accName('skillver');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

async function createEmployee(space) {
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', instructions: '只回复 OK，不做别的。' },
  });
  cleanups.unshift(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  return emp;
}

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

before(async () => {
  ({ page } = await app());
  me = await login();
});
after(async () => {
  const errors = [];
  for (const fn of cleanups) {
    try { await fn(); } catch (error) { errors.push(error); }
  }
  try {
    if (page) await go(page, '#/cc-agent');
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾失败');
});

test(acc.case('D-420', '历史版本：列表、和当前版本比、页面内确认后恢复为新版本'), async () => {
  const space = await createSpace();
  const skill = await api('POST', `/team/v1/spaces/${space.id}/skills`, { body: { name: accName('skill'), content: '# acc v1' } });
  await api('PUT', `/team/v1/skills/${skill.id}`, { body: { content: '# acc v2\n\nacc 第二版' } });
  await api('PUT', `/team/v1/skills/${skill.id}`, { body: { content: '# acc v3' } });

  await go(page, `#/team/${space.id}/skills/${skill.id}`);
  await seen(page.getByRole('button', { name: '第 3 版', exact: true }), '元信息里没有「第 3 版」');
  await press(page.getByRole('button', { name: '历史版本', exact: true }));
  const dialog = page.getByRole('dialog', { name: /历史版本/ });
  const items = dialog.getByRole('list', { name: '版本列表' }).getByRole('listitem');
  await items.nth(2).waitFor();
  const texts = await items.allInnerTexts();
  assert.deepEqual(texts.map((t) => t.match(/第 (\d+) 版/)?.[1]), ['3', '2', '1'], `版本列表不对：${texts.join(' | ')}`);
  assert.ok(texts[0].includes('当前'), '第 3 版没有标「当前」');
  assert.ok(texts.every((t) => t.includes(skill.created_by_name)), `版本没写谁改的：${texts.join(' | ')}`);

  await seen(dialog.getByText('第 2 版 → 当前第 3 版的变化', { exact: true }), '默认没选中第 2 版和当前比');
  await seen(dialog.getByText('SKILL.md', { exact: true }), '没有 SKILL.md 的差异');

  await press(dialog.getByRole('button', { name: '恢复为新版本', exact: true }));
  await seen(dialog.getByText(/把第 2 版的内容存成第 4 版？/), '没有页面内确认');
  await press(dialog.getByRole('button', { name: '恢复', exact: true }));
  await until(async () => (await items.first().innerText()).includes('第 4 版'), '列表顶上没有出现第 4 版');
  assert.ok((await items.first().innerText()).includes('从第 2 版恢复'), '第 4 版没写「从第 2 版恢复」');
  const fresh = await api('GET', `/team/v1/skills/${skill.id}`);
  assert.equal(fresh.version, 4);
  assert.equal(fresh.content, '# acc v2\n\nacc 第二版', '恢复后服务端正文不等于第 2 版');
});

test(acc.case('D-421', '保存时别人刚改过：提示「已是第 N 版」，草稿不丢，可以重新载入'), async () => {
  const space = await createSpace();
  const skill = await api('POST', `/team/v1/spaces/${space.id}/skills`, { body: { name: accName('skill'), content: '# acc 原文' } });

  await go(page, `#/team/${space.id}/skills/${skill.id}`);
  await press(page.getByRole('radio', { name: '原文', exact: true }));
  const editor = page.getByRole('textbox', { name: 'SKILL.md', exact: true });
  await editor.fill('# acc 我的修改');
  await api('PUT', `/team/v1/skills/${skill.id}`, { body: { content: '# acc 别人的修改' } });
  await press(page.getByRole('button', { name: '保存', exact: true }).first());

  const banner = page.getByRole('alert').filter({ hasText: '别人刚改过这个 Skill，已是第 2 版' });
  await seen(banner, '没有提示别人刚改过');
  assert.equal((await api('GET', `/team/v1/skills/${skill.id}`)).content, '# acc 别人的修改', '别人的修改被盖掉了');
  assert.equal(await editor.inputValue(), '# acc 我的修改', '自己的草稿没了');

  await press(banner.getByRole('button', { name: '重新载入', exact: true }));
  await banner.waitFor({ state: 'detached' });
  await until(async () => (await editor.inputValue()) === '# acc 别人的修改', '重新载入后不是别人的内容');
});

test(acc.case('D-422', '执行记录写着运行用的 Skill 版本'), weekly, async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const skill = await api('POST', `/team/v1/spaces/${space.id}/skills`, { body: { name: accName('skill'), content: '# acc v1' } });
  await api('PUT', `/team/v1/skills/${skill.id}`, { body: { content: '# acc v2' } });
  await api('POST', `/team/v1/employees/${emp.id}/skills/add`, { body: { skill_ids: [skill.id] } });
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    body: { title: accName('issue'), status: 'todo', assignee_type: 'employee', assignee_id: emp.id },
  });
  const run = await until(async () => {
    const [latest] = [...(await api('GET', `/team/v1/issues/${issue.id}/runs`))].sort((a, b) => b.created_at.localeCompare(a.created_at));
    return latest && ['completed', 'failed', 'cancelled'].includes(latest.status) && latest;
  }, '运行没有结束', 300_000);

  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  const log = page.getByRole('region', { name: '执行日志' });
  await press(log.locator(`[data-run-id="${run.id}"]`).getByRole('button', { name: '查看记录', exact: true }));
  const dialog = page.getByRole('dialog', { name: new RegExp(`${emp.name} · 执行记录`) });
  const line = dialog.getByTestId('run-skill-versions');
  await seen(line, '执行记录里没有用到的 Skill');
  const text = await line.innerText();
  assert.ok(text.includes('用到的 Skill') && text.includes(`${skill.name} 第 2 版`), `写的不对：${text}`);
  await press(dialog.getByRole('button', { name: '关闭', exact: true }));
});

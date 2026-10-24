// Team · Skills：D-222 手动新建 skill、加支持文件、回列表；D-223 在 skill 详情里挂载 / 停用 / 卸载数字员工、删除 skill。
// 团队空间、数字员工、skill 经控制面对外接口准备，收尾经接口删团队空间（skill 随空间删）和数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, test, USER } from './desktop.mjs';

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

async function login() {
  const r = await api('POST', '/auth/login', { body: { username: USER, password: PASSWORD } });
  return { token: String(r.node_token), userId: String(r.user.id) };
}

async function createSpace(token) {
  const name = accName('skills');
  const space = await api('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`, { token }));
  return space;
}

async function createEmployee(token, spaceId) {
  const emp = await api('POST', `/team/v1/spaces/${spaceId}/employees`, {
    token, body: { name: accName('emp'), engine: 'claude', access: 'space' },
  });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  return emp;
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
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(200);
  }
  assert.fail(label);
}

test(acc.case('D-222', '手动新建 skill：进详情、加支持文件、列表里显示来源和挂载数'), async () => {
  const me = await login();
  const space = await createSpace(me.token);
  const name = accName('skill');
  await go(page, `#/team/${space.id}/skills`);
  await press(page.getByRole('button', { name: '新建 Skill', exact: true }).first());
  const dialog = page.getByRole('dialog');  // 选了方式后标题会换成方式名
  await press(dialog.getByText('手动创建', { exact: true }));
  await dialog.getByLabel('名称', { exact: true }).fill(name);
  await dialog.getByLabel('描述', { exact: true }).fill('acc 描述');
  await dialog.getByLabel('SKILL.md', { exact: true }).fill('# acc 正文');
  await press(dialog.getByRole('button', { name: '创建', exact: true }));

  const h = await until(async () => {
    const value = await page.evaluate(() => location.hash);
    return /\/skills\/[^/]+$/.test(value) && value;
  }, '创建后没有进详情页');
  const skillId = decodeURIComponent(h.split('/').pop());
  const files = page.getByRole('navigation', { name: '文件' });
  await files.getByText('SKILL.md', { exact: true }).waitFor();
  assert.equal(await files.getByRole('listitem').count(), 1, '新建的 skill 应只有 SKILL.md');
  assert.equal(await page.getByLabel('SKILL.md', { exact: true }).inputValue(), '# acc 正文');

  await press(files.getByRole('button', { name: '新建文件', exact: true }));
  const pathInput = page.getByRole('textbox', { name: '新建文件', exact: true });
  await pathInput.fill('refs/a.md');
  await pathInput.press('Enter');
  const editor = page.getByLabel('refs/a.md', { exact: true });
  await editor.waitFor();
  await editor.fill('acc 支持文件');
  await press(page.getByRole('button', { name: '保存', exact: true }).first());
  await files.getByText('refs/a.md', { exact: true }).waitFor();
  await until(async () => {
    const fresh = await api('GET', `/team/v1/skills/${skillId}`, { token: me.token });
    return fresh.files.some((f) => f.path === 'refs/a.md' && f.content === 'acc 支持文件');
  }, '支持文件内容没有存到服务端');

  await go(page, `#/team/${space.id}/skills`);
  const row = page.getByRole('row').filter({ hasText: name });
  await row.waitFor();
  assert.ok(await row.getByText('acc 描述').isVisible(), '列表里没有描述');
  assert.ok(await row.getByText('在 Beatrice 中创建', { exact: true }).isVisible(), '来源不对');
  assert.ok(await row.getByRole('cell', { name: '0', exact: true }).isVisible(), '挂载的数字员工数应为 0');
});

test(acc.case('D-223', 'skill 详情里挂载、停用、卸载数字员工，删除 skill'), async () => {
  const me = await login();
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id);
  const skill = await api('POST', `/team/v1/spaces/${space.id}/skills`, {
    token: me.token, body: { name: accName('skill'), content: '# acc' },
  });
  await go(page, `#/team/${space.id}/skills/${skill.id}`);
  await press(page.getByRole('button', { name: '挂载', exact: true }));
  await press(page.getByRole('menuitem', { name: emp.name, exact: true }));
  const toggle = page.getByRole('switch', { name: `为 ${emp.name} 启用` });
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute('data-state'), 'checked', '刚挂载的应是启用');

  await press(toggle);
  await until(async () => {
    const list = await api('GET', `/team/v1/employees/${emp.id}/skills`, { token: me.token });
    return list.some((s) => s.id === skill.id && s.enabled === false);
  }, '关掉开关后服务端没有停用');

  await press(page.getByRole('button', { name: `从 ${emp.name} 卸载` }));
  await toggle.waitFor({ state: 'detached' });
  assert.deepEqual(await api('GET', `/team/v1/employees/${emp.id}/skills`, { token: me.token }), []);

  await press(page.getByRole('button', { name: '删除', exact: true }));
  await press(page.getByRole('dialog').getByRole('button', { name: '删除', exact: true }));
  await until(async () => (await page.evaluate(() => location.hash)).endsWith('/skills'), '删除后没有回到列表');
  await page.getByRole('button', { name: '新建 Skill', exact: true }).first().waitFor();
  assert.equal(await page.getByRole('row').filter({ hasText: skill.name }).count(), 0, '删掉的 skill 还在列表里');
});

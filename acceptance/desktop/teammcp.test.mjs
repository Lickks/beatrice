// Team · MCP：D-870 设置里的空间 MCP 库（添加、只写不回读的替换配置、重命名、删除）；D-871 数字员工自己的 MCP 按条增删改；
// D-872 把空间库条目分配给数字员工、启停、移除；三个来源在「能力 → MCP」里是一个列表。
// 团队空间、数字员工经控制面对外接口准备；建出来的数字员工收尾时连 AI 账号一起删。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, TEAM_MODEL, test, USER } from './desktop.mjs';

let page;
const cleanups = [];
const aiUsers = [];

async function api(method, path, { token, body } = {}) {
  const res = await fetch(`${CP_URL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok && !json.error, result: json.result, body: json };
}

async function must(method, path, opts) {
  const r = await api(method, path, opts);
  if (!r.ok) throw new Error(`${method} ${path} 失败: ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
  return r.result;
}

async function login() {
  const r = await must('POST', '/auth/login', { body: { username: USER, password: PASSWORD } });
  return { token: String(r.node_token), userId: String(r.user.id) };
}

async function createSpace(token) {
  const name = accName('team');
  const space = await must('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  cleanups.push(() => must('DELETE', `/team/v1/spaces/${space.id}`, { token }));
  return space;
}

async function createEmployee(token, spaceId) {
  const emp = await must('POST', `/team/v1/spaces/${spaceId}/employees`, {
    token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL },
  });
  aiUsers.push(emp.username);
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
  for (const username of aiUsers) {
    try {
      await admin('admin_operator_node_data_cleanup', { name: username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
      await admin('admin_operator_delete', { name: username });
    } catch (error) { errors.push(error); }
  }
  try {
    if (page) await go(page, '#/cc-agent');
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾失败');
});

async function waitFor(pred, label, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(300);
  }
  assert.fail(label);
}

async function openMcpTab(space, emp) {
  await go(page, `#/team/${space.id}/employees/${emp.id}`);
  await press(page.getByRole('tab', { name: '能力', exact: true }));
  await press(page.getByRole('tab', { name: 'MCP', exact: true }));
  await page.getByRole('region', { name: 'MCP', exact: true }).waitFor();
}

test(acc.case('D-870', '设置里的空间 MCP 库：添加、替换配置从空白开始、重命名、删除'), async () => {
  const me = await login();
  const space = await createSpace(me.token);
  const name = accName('mcp');
  const secret = accName('token');
  const library = () => must('GET', `/team/v1/spaces/${space.id}/mcp-servers`, { token: me.token });

  await go(page, `#/team/${space.id}/settings?tab=mcp`);
  await press(page.getByRole('button', { name: '添加 MCP Server', exact: true }));
  const add = page.getByRole('dialog', { name: '添加 MCP Server' });
  await add.getByLabel('名称', { exact: true }).fill(name);
  await add.getByLabel('启动命令', { exact: true }).fill('npx');
  await press(add.getByRole('button', { name: '添加环境变量', exact: true }));
  await add.getByLabel('变量名', { exact: true }).fill('TOKEN');
  await add.getByLabel('值', { exact: true }).fill(secret);
  await press(add.getByRole('button', { name: '添加', exact: true }));
  const row = page.getByRole('listitem').filter({ hasText: name });
  await seen(row.getByText('STDIO', { exact: true }), '库列表里没有这一行或连接方式不是 STDIO');
  await seen(row.getByText('未分配给任何数字员工', { exact: true }), '没写「未分配给任何数字员工」');
  const saved = await library();
  assert.deepEqual(saved.map((s) => [s.name, s.transport]), [[name, 'stdio']], '服务端库里没有它');
  assert.ok(!JSON.stringify(saved).includes(secret), '库列表读到了环境变量的值');

  await press(row.getByRole('button', { name: `替换配置 ${name}`, exact: true }));
  const replace = page.getByRole('dialog', { name: `替换 ${name} 的配置` });
  await replace.waitFor();
  assert.equal(await replace.getByLabel('名称', { exact: true }).count(), 0, '替换配置的弹窗里还有名称框');
  assert.equal(await replace.getByLabel('启动命令', { exact: true }).inputValue(), '', '替换配置没有从空白开始');
  await press(replace.getByRole('button', { name: /^Streamable HTTP/ }));
  await replace.getByLabel('服务地址', { exact: true }).fill('https://example.invalid/mcp');
  await press(replace.getByRole('button', { name: '替换配置', exact: true }));
  await seen(row.getByText('Streamable HTTP', { exact: true }), '替换后这一行不是 Streamable HTTP');

  const renamed = accName('mcp');
  await press(row.getByRole('button', { name: `重命名 ${name}`, exact: true }));
  await page.getByRole('textbox', { name: '重命名', exact: true }).fill(renamed);
  await press(page.getByRole('button', { name: '保存名称', exact: true }));
  const renamedRow = page.getByRole('listitem').filter({ hasText: renamed });
  await seen(renamedRow, '改名后列表里没有新名字');
  await waitFor(async () => (await library())[0]?.name === renamed, '服务端名称没改');

  await press(renamedRow.getByRole('button', { name: `删除 ${renamed}`, exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }));
  await waitFor(async () => (await renamedRow.count()) === 0, '删除后这一行还在');
  assert.deepEqual(await library(), [], '服务端库里还有它');
});

test(acc.case('D-871', '数字员工自己的 MCP 按条添加、编辑、重命名、删除'), async () => {
  const me = await login();
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id);
  const name = accName('mcp');
  const config = async () => (await must('GET', `/team/v1/employees/${emp.id}`, { token: me.token })).mcp_config ?? {};

  await openMcpTab(space, emp);
  const card = page.getByRole('region', { name: 'MCP', exact: true });
  await press(card.getByRole('button', { name: '添加', exact: true }));
  await press(page.getByRole('menuitem', { name: '新建 MCP Server' }));
  const add = page.getByRole('dialog', { name: '添加 MCP Server' });
  await add.getByLabel('名称', { exact: true }).fill(name);
  await press(add.getByRole('button', { name: /^Streamable HTTP/ }));
  await add.getByLabel('服务地址', { exact: true }).fill('https://example.invalid/mcp');
  await press(add.getByRole('button', { name: '添加请求头', exact: true }));
  await add.getByLabel('请求头名称', { exact: true }).fill('X-Acc');
  await add.getByLabel('值', { exact: true }).fill('acc-value');
  await press(add.getByRole('button', { name: '添加', exact: true }));
  await seen(card.getByText(name, { exact: true }), '列表里没有新加的这一条');
  await waitFor(async () => JSON.stringify((await config())[name]) ===
    JSON.stringify({ type: 'http', url: 'https://example.invalid/mcp', headers: { 'X-Acc': 'acc-value' } }), '服务端 MCP 配置里没有这一条');

  await press(card.getByRole('button', { name: `编辑配置 ${name}`, exact: true }));
  const edit = page.getByRole('dialog', { name: `编辑 ${name} 的配置` });
  await edit.waitFor();
  assert.equal(await edit.getByLabel('服务地址', { exact: true }).inputValue(), 'https://example.invalid/mcp', '编辑弹窗里地址不对');
  assert.equal(await edit.getByLabel('请求头名称', { exact: true }).inputValue(), 'X-Acc', '编辑弹窗里请求头不对');
  await press(edit.getByRole('button', { name: '关闭', exact: true }));

  const renamed = accName('mcp');
  await press(card.getByRole('button', { name: `重命名 ${name}`, exact: true }));
  await card.getByRole('textbox', { name: '重命名', exact: true }).fill(renamed);
  await press(card.getByRole('button', { name: '保存名称', exact: true }));
  await waitFor(async () => { const c = await config(); return renamed in c && !(name in c); }, '服务端没换成新名字');

  await press(card.getByRole('button', { name: `删除 ${renamed}`, exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }));
  await waitFor(async () => !(renamed in (await config())), '服务端还有这一条');
  await press(card.getByRole('button', { name: '更多操作', exact: true }));
  await press(page.getByRole('menuitem', { name: '以 JSON 编辑' }));
  const json = page.getByRole('dialog', { name: 'MCP 配置' });
  await seen(json.getByRole('textbox', { name: 'MCP 配置', exact: true }), '「编辑 JSON」没有打开整段 JSON 的「MCP 配置」');
  await page.keyboard.press('Escape');
});

test(acc.case('D-872', '把空间库的 MCP 分配给数字员工、启停、移除；三个来源合在一个列表里'), async () => {
  const me = await login();
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id);
  const server = await must('POST', `/team/v1/spaces/${space.id}/mcp-servers`, {
    token: me.token, body: { name: accName('mcp'), config: { command: 'npx' } },
  });
  const assigned = () => must('GET', `/team/v1/employees/${emp.id}/mcp-servers`, { token: me.token });

  await openMcpTab(space, emp);
  const card = page.getByRole('region', { name: 'MCP', exact: true });
  await seen(card.getByText('还没有 MCP Server。', { exact: true }), '三个来源都空时没写「还没有 MCP Server。」', 15_000);
  assert.equal(await page.getByRole('region', { name: /团队空间 MCP Server|工位自带/ }).count(), 0, '还分成了几块');
  await press(card.getByRole('button', { name: '添加', exact: true }));
  await press(page.getByRole('menuitem').filter({ hasText: server.name }));
  const row = card.getByRole('listitem').filter({ hasText: server.name });
  await seen(row.getByText('团队空间', { exact: true }), '分配来的这一行没标「团队空间」');
  const toggle = card.getByRole('switch', { name: `为这名数字员工启用 ${server.name}`, exact: true });
  await seen(toggle, '分配后没有这一行的开关');
  assert.equal(await toggle.getAttribute('aria-checked'), 'true', '分配后开关不是开的');
  await waitFor(async () => (await assigned()).some((s) => s.id === server.id && s.enabled), '服务端分配列表里没有它');
  await press(toggle);
  await waitFor(async () => (await assigned()).some((s) => s.id === server.id && s.enabled === false), '关掉后服务端还是启用');
  await press(card.getByRole('button', { name: `从这名数字员工移除 ${server.name}`, exact: true }));
  await waitFor(async () => (await assigned()).length === 0, '移除后服务端分配列表不空');
  await seen(card.getByText('还没有 MCP Server。', { exact: true }), '移除后这一行还在');
});

// Team · 数字员工：D-207 手动新建 + 登记 SSH 主机；D-208 AI 起草后修改保存；D-1090 起草后继续和 AI 对话改；D-1091 没建完的 AI 草稿接着做、丢弃；D-209 Access 指定成员；D-210 转交所有者；
// D-307 顶栏「对话 / 分配任务 / ⋯」；D-308 概览「进行中 / 最近完成」与完整运行列表；D-314 新建直接是左栏对话与右栏表单、表单默认值；D-1984 新建页只有一个页面、不发话也能直接建；
// D-315 指令页签直接改、保留换行；D-331 完整运行列表的任务 / 对话链接；D-332 未保存提醒与「已保存」；
// D-333 新建时头像不预设、选好才能建，勾 Skills；D-334 详情标题区和属性栏；D-340 名称重名（新建、改名）；D-344 设置页自动存（常规、谁能用各存各的）、整段 MCP JSON 在「能力 → MCP」；
// D-345 归档横幅与「恢复」、已归档列表；D-346 重名不分大小写；D-347 未保存确认框 Ctrl+Enter 是继续编辑；
// D-462 删除已归档的员工（确认框写释放多少磁盘）；D-690「工作」页签；D-691 列表统计列、排序、列显隐；D-692 拼音搜索、模型筛选；
// D-693 批量归档 / 恢复；D-694 概览成功率、平均耗时；D-695 开场建议预览与对话里的「自定义开场建议」；D-600 停一次运行、停止全部运行。
// D-1525 手填的新建表单离开再回来还在；D-1526 头像上传先裁剪；D-1982 头像弹层悬停预览、点击选中、看大图；D-1983 头像形状；D-2001 头像按钮和头像一样大；D-1527 选 Skill 的两处列表可搜索；D-1528 运行列表行自带任务编号和标题、可键盘打开；
// D-1529 执行记录搜索与类型过滤多选并记住；D-1530 设置页自动存。
// D-1675 新建时「指令」是富文本编辑器、Markdown 原样存；D-1805 模型和思考强度一开始就是具体值，没有「引擎默认」；
// D-2002 新建页面包屑「数字员工」点得动、底栏按钮不被右下角浮动对话钮盖住；D-2005 详情页签分「能力」「设置」两组、Skill / MCP 各是一个列表。
// 团队空间、临时账号经控制面对外接口准备；建出来的数字员工收尾时连 AI 账号一起删。
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, pickOption, press, seen, TEAM_MODEL, test, USER, WEEKLY } from './desktop.mjs';

let page;
const cleanups = [];
const aiUsers = [];

// 新建时头像不预设：还没选才点弹层里的第一张
async function ensureAvatar() {
  const trigger = page.getByRole('button', { name: '更换头像', exact: true });
  if (await trigger.locator('[data-avatar]').count()) return;
  await press(trigger);
  await press(page.locator('[data-avatar-popover] [role="tabpanel"] button').first());
}

const TARGET = { host: 'beatrice-sshd-lab', user: 'sshtest', password: 'sshtest123' };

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

async function login(username, password) {
  const r = await must('POST', '/auth/login', { body: { username, password } });
  return { token: String(r.node_token), userId: String(r.user.id), nodeUrl: String(r.node.url) };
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

async function createSpace(token) {
  const name = accName('team');
  const space = await must('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  cleanups.push(() => must('DELETE', `/team/v1/spaces/${space.id}`, { token }));
  return space;
}

async function addMember(token, spaceId, userId) {
  await must('POST', `/team/v1/spaces/${spaceId}/members`, { token, body: { user_id: userId, role: 'member' } });
}

/** 经接口建一个数字员工（D-209、D-210 的前置），记下 AI 账号收尾删。 */
async function createEmployee(token, spaceId, body = {}) {
  const emp = await must('POST', `/team/v1/spaces/${spaceId}/employees`, {
    token, body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, ...body },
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
  // 团队空间删掉后再删数字员工的 AI 账号和它在节点上的数据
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

const heading = () => page.locator('header h1');
const hash = () => page.evaluate(() => location.hash);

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

async function openEmployees(space) {
  await go(page, `#/team/${space.id}/employees`);
  await page.getByRole('button', { name: '新建数字员工', exact: true }).waitFor();
}

async function openDetail(space, emp) {
  await go(page, `#/team/${space.id}/employees/${emp.id}`);
  await page.getByRole('tab', { name: '概览', exact: true }).waitFor();
}

/** 列表「我的」范围里的数字员工名称。 */
async function mineNames() {
  await press(page.getByRole('tab', { name: /^我的/ }));
  await page.waitForTimeout(500);
  return page.getByRole('row').allInnerTexts();
}

async function employeeIdFromHash(space) {
  const h = await waitFor(async () => {
    const value = await hash();
    return value.startsWith(`#/team/${space.id}/employees/`) ? value : null;
  }, '创建后没有进到详情页');
  return decodeURIComponent(h.split('/').pop());
}

test(acc.case('D-207', '手动新建数字员工，并在它的配置页登记 SSH 主机'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const name = accName('emp');
  const hostId = accName('sshhost');

  await openEmployees(space);
  await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
  await page.getByLabel('名称', { exact: true }).fill(name);
  await press(page.getByRole('radio', { name: 'Claude Code', exact: true }));
  await ensureAvatar();
  await press(page.getByRole('button', { name: '创建', exact: true }));
  const id = await employeeIdFromHash(space);
  const emp = await must('GET', `/team/v1/employees/${id}`, { token: me.token });
  aiUsers.push(emp.username);
  await waitFor(async () => (await heading().innerText()).includes(name), '详情页标题不是新建的名称');

  await openEmployees(space);
  assert.ok((await mineNames()).some((t) => t.includes(name)), '列表「我的」里没有刚建的数字员工');

  await openDetail(space, emp);
  await press(page.getByRole('tab', { name: '设置', exact: true }));
  await press(page.getByRole('tab', { name: 'SSH 主机', exact: true }));
  await press(page.getByRole('button', { name: '添加', exact: true }));
  await page.getByLabel('别名', { exact: true }).fill(hostId);
  await page.getByLabel('主机名', { exact: true }).fill(TARGET.host);
  await page.getByLabel('用户', { exact: true }).fill(TARGET.user);
  await press(page.getByRole('button', { name: '密码', exact: true }));
  await page.locator('input[type="password"]').fill(TARGET.password);
  await press(page.getByRole('button', { name: '添加机器', exact: true }));
  await page.getByText(hostId, { exact: true }).waitFor({ timeout: 60_000 });

  const hosts = await must('GET', `/team/v1/employees/${id}/ssh-hosts`, { token: me.token });
  assert.ok(hosts.hosts.some((h) => h.id === hostId), '数字员工的主机清单里没有刚登记的主机');
  const mine = await fetch(`${me.nodeUrl}/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${me.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ssh_host_list', params: {} }),
  }).then((r) => r.json());
  assert.ok(!(mine.result?.hosts ?? []).some((h) => h.id === hostId), '主机落进了我自己的远程主机列表');
  await must('DELETE', `/team/v1/employees/${id}/ssh-hosts/${encodeURIComponent(hostId)}`, { token: me.token });
});

test(acc.case('D-208', '让 AI 起草数字员工配置，改完再保存'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const name = accName('emp');

  await openEmployees(space);
  await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
  await press(page.getByRole('radio', { name: 'Codex', exact: true }));
  const chat = page.getByRole('complementary', { name: '继续和 AI 调整' });
  await chat.getByLabel('对 AI 说', { exact: true }).fill('审查前端合并请求，只在评论里给结论，不改代码');
  await press(chat.getByRole('button', { name: '发送', exact: true }));
  const nameInput = page.getByLabel('名称', { exact: true });
  await waitFor(async () => (await nameInput.inputValue()).trim() !== '', 'AI 草稿没有填名称', 120_000);
  assert.ok((await page.getByLabel('描述', { exact: true }).inputValue()).trim(), 'AI 草稿没有填描述');
  assert.ok((await page.getByLabel('指令', { exact: true }).innerText()).trim(), 'AI 草稿没有填指令');
  await nameInput.fill(name);
  await ensureAvatar();
  await press(page.getByRole('button', { name: '创建', exact: true }));
  const id = await employeeIdFromHash(space);
  const emp = await must('GET', `/team/v1/employees/${id}`, { token: me.token });
  aiUsers.push(emp.username);
  assert.equal(emp.name, name);
  assert.equal(emp.engine, 'codex');
  await waitFor(async () => (await heading().innerText()).includes(name), '详情页没有显示改过的名称');
  await seen(page.getByRole('complementary').getByText('Codex', { exact: true }), '属性栏引擎不是 Codex');
});

/** 新建页左栏发第一句，等第一版草稿回来（名称已填）再返回名称框。 */
async function startAiDraft(idea) {
  await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
  const chat = page.getByRole('complementary', { name: '继续和 AI 调整' });
  await chat.getByLabel('对 AI 说', { exact: true }).fill(idea);
  await press(chat.getByRole('button', { name: '发送', exact: true }));
  const nameInput = page.getByLabel('名称', { exact: true });
  await waitFor(async () => (await nameInput.inputValue()).trim() !== '', '第一版草稿没有回来', 120_000);
  return nameInput;
}

test(acc.case('D-1090', '起草后在对话栏继续和 AI 调整，手改的内容不被覆盖'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const name = accName('emp');

  await openEmployees(space);
  const nameInput = await startAiDraft('审查前端合并请求，只在评论里给结论，不改代码');
  const chat = page.getByRole('complementary', { name: '继续和 AI 调整' });
  await nameInput.fill(name);
  const oldInstructions = await page.getByLabel('指令', { exact: true }).innerText();
  await chat.getByLabel('对 AI 说', { exact: true }).fill('指令里再加一条：每次评论都先写一句话总结');
  await press(chat.getByRole('button', { name: '发送', exact: true }));
  await waitFor(async () => (await page.getByLabel('指令', { exact: true }).innerText()) !== oldInstructions, '对话后指令框内容没变', 120_000);
  assert.equal(await nameInput.inputValue(), name, 'AI 把我手改的名称覆盖了');
  assert.ok((await chat.innerText()).includes('每次评论都先写一句话总结'), '对话栏里没有我说的话');

  await ensureAvatar();
  await press(page.getByRole('button', { name: '创建', exact: true }));
  const id = await employeeIdFromHash(space);
  const emp = await must('GET', `/team/v1/employees/${id}`, { token: me.token });
  aiUsers.push(emp.username);
  assert.equal(emp.name, name);
  await waitFor(async () => (await heading().innerText()).includes(name), '详情页没有显示改过的名称');
  assert.deepEqual(await must('GET', `/team/v1/spaces/${space.id}/employees/draft-sessions`, { token: me.token }), [], '建好后草稿还留着');
});

test(acc.case('D-2002', '新建页面包屑「数字员工」点得动，底栏不被浮动对话钮盖住'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  await openEmployees(space);
  await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
  const create = page.getByRole('button', { name: '创建', exact: true });
  const fab = page.locator('[data-floating-chat="fab"]');
  await seen(fab, '新建页右下角没有浮动对话钮');
  const [a, b] = [await create.boundingBox(), await fab.boundingBox()];
  const overlap = a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
  assert.ok(!overlap, `「创建」被浮动对话钮盖住：创建 ${JSON.stringify(a)}，浮钮 ${JSON.stringify(b)}`);
  // 标题行是窗口拖拽区：面包屑不挖 no-drag，真点下去会被当成拖窗口吞掉（CDP 点击绕过系统命中测试，只能看它和上层到标题行之间的区域标记）
  const header = page.locator('header').filter({ has: page.locator('h1') }).filter({ hasText: '新建数字员工' });
  await seen(header, '新建页标题行不是「数字员工 › 新建数字员工」');
  const back = header.getByRole('button', { name: '数字员工', exact: true });
  const region = await back.evaluate((el) => {
    for (let n = el; n && n.tagName !== 'HEADER'; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if ((cs.getPropertyValue('-webkit-app-region') || cs.getPropertyValue('app-region')) === 'no-drag') return 'no-drag';
    }
    return 'drag';
  });
  assert.equal(region, 'no-drag', '面包屑「数字员工」落在窗口拖拽区里，点了没反应');
  await press(back);
  await waitFor(async () => (await hash()).endsWith(`/team/${space.id}/employees`), '点面包屑「数字员工」没回到数字员工列表');
});

test(acc.case('D-1091', '没建完的 AI 草稿能从入口接着做，也能丢弃'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const name = accName('emp');

  await openEmployees(space);
  const nameInput = await startAiDraft('整理每周站会纪要并发到任务评论里');
  await nameInput.fill(name);
  // 等自动存盘落到 Server，再离开页面
  await waitFor(async () => {
    const list = await must('GET', `/team/v1/spaces/${space.id}/employees/draft-sessions`, { token: me.token });
    return list.length === 1 && list[0].name === name;
  }, '手改的名称没有自动存进草稿');
  await openEmployees(space);

  await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
  await press(page.getByRole('button', { name: /你有 1 份没建完的 AI 草稿/ }));
  const resumed = page.getByLabel('名称', { exact: true });
  await resumed.waitFor({ timeout: 15_000 });
  assert.equal(await resumed.inputValue(), name, '接着做时名称不是我手改的');
  const chat = page.getByRole('complementary', { name: '继续和 AI 调整' });
  assert.ok((await chat.innerText()).includes('整理每周站会纪要并发到任务评论里'), '对话栏里没有之前的对话');

  await press(chat.getByRole('button', { name: '丢弃草稿', exact: true }));
  await press(page.getByRole('dialog').getByRole('button', { name: '丢弃草稿', exact: true }));
  await chat.getByRole('group', { name: '试试这些示例', exact: true }).waitFor({ timeout: 10_000 });
  assert.equal(await page.getByLabel('名称', { exact: true }).inputValue(), '', '丢弃后右栏表单还留着原来的名称');
  assert.equal(await page.getByRole('button', { name: /没建完的 AI 草稿/ }).count(), 0, '丢弃后入口还有草稿提示');
  assert.deepEqual(await must('GET', `/team/v1/spaces/${space.id}/employees/draft-sessions`, { token: me.token }), []);
});

test(acc.case('D-1984', '新建数字员工只有一个页面：左栏对话、右栏表单，不发话也能直接建'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const name = accName('emp');

  await openEmployees(space);
  await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
  const chat = page.getByRole('complementary', { name: '继续和 AI 调整' });
  await seen(chat.getByRole('group', { name: '试试这些示例', exact: true }), '左栏对话还没开口时没有三条示例');
  await page.getByLabel('名称', { exact: true }).fill(name);
  await ensureAvatar();
  await press(page.getByRole('button', { name: '创建', exact: true }));
  const id = await employeeIdFromHash(space);
  const emp = await must('GET', `/team/v1/employees/${id}`, { token: me.token });
  aiUsers.push(emp.username);
  assert.equal(emp.name, name);
  assert.deepEqual(await must('GET', `/team/v1/spaces/${space.id}/employees/draft-sessions`, { token: me.token }), [], '只填表单也留下了草稿');
});

test(acc.case('D-209', 'Access 设为指定成员后，名单里的成员能看到并调用'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const listed = await tmpAccount();
  const other = await tmpAccount();
  await addMember(me.token, space.id, listed.userId);
  await addMember(me.token, space.id, other.userId);
  const emp = await createEmployee(me.token, space.id);
  assert.equal((await api('GET', `/team/v1/employees/${emp.id}`, { token: listed.token })).status, 404);

  await openDetail(space, emp);
  await press(page.getByRole('tab', { name: '设置', exact: true }));
  await press(page.getByRole('tab', { name: '谁能用', exact: true }));
  await press(page.getByRole('radio', { name: '指定成员', exact: true }));
  const field = page.getByRole('button', { name: '指定成员', exact: true });
  assert.equal((await field.innerText()).trim(), '选择成员', '没选人时框里不是「选择成员」');
  await press(field);
  const list = page.getByRole('listbox', { name: '指定成员' });
  await list.locator('xpath=..').getByPlaceholder('搜索…', { exact: true }).waitFor();
  const row = list.locator(`[role="option"][data-value="${listed.userId}"]`);
  await row.locator('[data-avatar]').waitFor();
  await press(row);
  await page.keyboard.press('Escape');
  await list.waitFor({ state: 'detached' });
  await field.locator('[data-avatar]').waitFor();

  const seen = await waitFor(async () => {
    const r = await api('GET', `/team/v1/employees/${emp.id}`, { token: listed.token });
    return r.ok ? r.result : null;
  }, '名单里的成员停手后还是看不到它（设置页没有自动存）', 15_000);
  assert.equal(seen.can_invoke, true, '名单里的成员不能调用它');
  assert.equal((await api('GET', `/team/v1/employees/${emp.id}`, { token: other.token })).status, 404, '没被勾选的成员也看得到它');
});

test(acc.case('D-210', '转交所有者只改所有者'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const next = await tmpAccount();
  await addMember(me.token, space.id, next.userId);
  const emp = await createEmployee(me.token, space.id, { custom_env: { GITLAB_TOKEN: 'acc-token' } });

  await openDetail(space, emp);
  await press(page.getByRole('button', { name: '更多操作', exact: true }));
  await press(page.getByRole('menuitem', { name: '转交所有者', exact: true }));
  const dialog = page.getByRole('dialog');
  await pickOption(dialog.getByLabel('新所有者', { exact: true }), { value: next.userId });
  await press(dialog.getByRole('button', { name: '确认转交', exact: true }));
  await page.getByRole('region', { name: '属性', exact: true }).getByText(next.username, { exact: true }).waitFor();

  await openEmployees(space);
  assert.ok(!(await mineNames()).some((t) => t.includes(emp.name)), '转交后「我的」里还有它');
  const moved = await must('GET', `/team/v1/employees/${emp.id}`, { token: next.token });
  assert.equal(moved.owner_id, next.userId);
  assert.equal(moved.custom_env_count, 1, '转交后环境变量个数变了');
});

test(acc.case('D-307', '详情顶栏是「对话」和实心「分配任务」，其余操作收在「⋯」里'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id);

  await openDetail(space, emp);
  const header = page.locator('header');
  await seen(header.getByRole('button', { name: '对话', exact: true }), '顶栏没有「对话」');
  for (const name of ['编辑', '复制', '归档']) {
    assert.equal(await header.getByRole('button', { name, exact: true }).count(), 0, `顶栏还有单独的「${name}」按钮`);
  }
  await press(header.getByRole('button', { name: '分配任务', exact: true }));
  const create = page.getByRole('dialog');
  await create.waitFor();
  await seen(create.getByText(emp.name, { exact: true }).first(), '新建任务窗口的负责人不是这名数字员工');
  await page.keyboard.press('Escape');
  await create.waitFor({ state: 'detached' });

  await press(header.getByRole('button', { name: '更多操作', exact: true }));
  const menu = page.getByRole('menu');
  await menu.waitFor();
  assert.deepEqual((await menu.getByRole('menuitem').allInnerTexts()).map((t) => t.trim()), ['编辑', '复制', '转交所有者', '归档', '删除']);
  await press(menu.getByRole('menuitem', { name: '编辑', exact: true }));
  await waitFor(
    async () => (await page.getByRole('tab', { name: '设置', exact: true }).getAttribute('aria-selected')) === 'true',
    '点「编辑」没有切到「设置」页签',
  );
});

test(acc.case('D-308', '运行失败后，员工概览的「最近完成」和「运行」页签都看得到这条任务'), { skip: !WEEKLY && '每周档' }, async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id, { access: 'space', instructions: '只回复 OK，不做别的。' });
  const project = await must('POST', `/team/v1/spaces/${space.id}/projects`, { token: me.token, body: { title: accName('proj') } });
  await must('POST', `/team/v1/projects/${project.id}/resources`, {
    token: me.token,
    body: { kind: 'awb', ref: { source: 'git', git_url: 'https://acc-unreachable.invalid/acc/broken.git' } },
  });
  const title = accName('issue');
  const issue = await must('POST', `/team/v1/spaces/${space.id}/issues`, {
    token: me.token,
    body: { title, status: 'todo', project_id: project.id, assignee_type: 'employee', assignee_id: emp.id },
  });
  const deadline = Date.now() + 300_000;
  let run;
  while (Date.now() < deadline) {
    const runs = await must('GET', `/team/v1/issues/${issue.id}/runs`, { token: me.token });
    run = runs.find((r) => ['completed', 'failed', 'cancelled'].includes(r.status));
    if (run) break;
    await new Promise((r) => setTimeout(r, 2_000));
  }
  assert.equal(run?.status, 'failed', `仓库拉不下来，运行却是 ${run?.status ?? '没结束'}`);

  await openDetail(space, emp);
  const now = page.getByRole('region', { name: '进行中', exact: true });
  await seen(now.getByText('现在没有在跑的工作。', { exact: true }), '「进行中」没有写现在没有在跑的工作');
  const recent = page.getByRole('region', { name: '最近完成', exact: true });
  const row = recent.locator(`[data-run-id="${run.id}"]`);
  await seen(row, '「最近完成」里没有这次运行', 15_000);
  const text = await row.innerText();
  assert.ok(text.includes(issue.identifier) && text.includes(title), `这一行没有任务编号和标题：${text}`);
  assert.ok(text.includes('失败'), `这一行没有「失败」：${text}`);
  assert.ok(!text.includes('mention://'), `这一行露出了原始提及链接：${text}`);
  await press(row.getByRole('button').first());
  // 执行记录弹窗的标题显示「员工 · 触发方式」，「执行记录」在它的无障碍名里
  await seen(page.getByRole('dialog', { name: /执行记录/ }), '点这一行没有打开执行记录');
  await page.keyboard.press('Escape');

  await press(page.getByRole('button', { name: /^查看全部/ }));
  await press(page.getByRole('radio', { name: /^失败/ }));
  const tableRow = page.locator(`tr[data-run-id="${run.id}"]`);
  await seen(tableRow, '「运行」页签筛「失败」后没有这条运行');
  assert.ok((await tableRow.innerText()).includes(issue.identifier), '「运行」页签那一行没有任务编号');
  await seen(tableRow.getByRole('button', { name: '查看记录' }), '「运行」页签那一行没有「查看记录」');
});

test(acc.case('D-314', '新建直接是左栏对话和右栏表单，表单默认 Claude Code、模型和思考强度直接可见，缺名称时写明原因'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const name = accName('emp');

  await openEmployees(space);
  await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
  await seen(page.getByRole('complementary', { name: '继续和 AI 调整' }), '新建时左栏没有对话栏');
  assert.equal(await page.getByText('你想怎么开始？', { exact: true }).count(), 0, '还有起点选择页');
  const engine = page.getByRole('radio', { name: 'Claude Code', exact: true });
  await engine.waitFor();
  assert.equal(await engine.getAttribute('aria-checked'), 'true', '引擎没有默认选中 Claude Code');
  await seen(page.getByRole('button', { name: /^模型[:：]/ }), '一开始看不到模型选择');
  await seen(page.getByRole('radiogroup', { name: '思考强度', exact: true }), '一开始看不到思考强度');
  const submit = page.getByRole('button', { name: '创建', exact: true });
  assert.equal(await submit.isDisabled(), true, '没填名称也能点创建');
  await seen(page.getByText('填写名称后才能创建', { exact: true }), '创建按不了时没有写原因');
  await page.getByLabel('名称', { exact: true }).fill(name);
  await ensureAvatar();
  assert.equal(await submit.isDisabled(), false, '填好名称后创建还是按不了');
  await press(submit);
  const id = await employeeIdFromHash(space);
  const emp = await must('GET', `/team/v1/employees/${id}`, { token: me.token });
  aiUsers.push(emp.username);
  assert.equal(emp.name, name);
  assert.equal(emp.engine, 'claude');
});

test(acc.case('D-315', '指令页签直接在大框里改，保存后换行还在'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id, { instructions: 'acc 第一行' });
  const next = 'acc 第一行\nacc 第二行';

  await openDetail(space, emp);
  await press(page.getByRole('tab', { name: '能力', exact: true }));
  const box = page.getByRole('textbox', { name: '指令', exact: true });
  await box.waitFor();
  assert.equal(await page.getByRole('button', { name: '编辑', exact: true }).count(), 0, '指令页还有「编辑」按钮');
  await box.fill(next);
  await press(page.getByRole('button', { name: '保存', exact: true }));
  await waitFor(async () => (await must('GET', `/team/v1/employees/${emp.id}`, { token: me.token })).instructions === next, '保存后指令不是两行');

  await openDetail(space, emp);
  await press(page.getByRole('tab', { name: '能力', exact: true }));
  await waitFor(async () => (await page.getByRole('textbox', { name: '指令', exact: true }).inputValue()) === next, '重新打开后换行没了');
});

/** 经接口把这名员工还在排队 / 运行的运行都停掉（拉不下仓库的运行通常已经失败，停不了的忽略）。 */
async function stopRuns(token, spaceId, empId) {
  const runs = await must('GET', `/team/v1/spaces/${spaceId}/runs?employee_id=${empId}&include_chats=true`, { token });
  for (const r of runs) {
    if (['queued', 'deferred', 'dispatched', 'running', 'waiting_local_directory'].includes(r.status)) {
      await api('POST', `/team/v1/runs/${r.id}/cancel`, { token });
    }
  }
}

test(acc.case('D-331', '「运行」页签的任务标题和私聊对话标题都能点回干活的地方'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id);
  const project = await must('POST', `/team/v1/spaces/${space.id}/projects`, { token: me.token, body: { title: accName('proj') } });
  await must('POST', `/team/v1/projects/${project.id}/resources`, {
    token: me.token,
    body: { kind: 'awb', ref: { source: 'git', git_url: 'https://acc-unreachable.invalid/acc/broken.git' } },
  });
  const title = accName('issue');
  const issue = await must('POST', `/team/v1/spaces/${space.id}/issues`, {
    token: me.token,
    body: { title, status: 'todo', project_id: project.id, assignee_type: 'employee', assignee_id: emp.id },
  });
  const chatTitle = accName('chat');
  const chat = await must('POST', `/team/v1/spaces/${space.id}/chats`, {
    token: me.token, body: { employee_id: emp.id, project_id: project.id, title: chatTitle },
  });
  cleanups.push(() => must('DELETE', `/team/v1/chats/${chat.id}`, { token: me.token }));
  cleanups.push(() => stopRuns(me.token, space.id, emp.id));
  await must('POST', `/team/v1/chats/${chat.id}/messages`, { token: me.token, body: { locale: 'zh-CN', content: '只回复 OK' } });

  await openDetail(space, emp);
  await press(page.getByRole('button', { name: /^查看全部/ }));
  const chatRow = page.locator('tr[data-run-id]', { hasText: chatTitle }).first();
  await seen(chatRow, '「运行」页签没有私聊对话那一行', 15_000);
  assert.ok((await chatRow.innerText()).includes('对话'), '私聊那一行的触发方式不是「对话」');
  const issueRow = page.locator('tr[data-run-id]', { hasText: issue.identifier }).first();
  await seen(issueRow, '「运行」页签没有任务那一行', 15_000);
  assert.ok((await issueRow.innerText()).includes(title), '任务那一行没有任务标题');

  await press(chatRow.getByRole('link', { name: chatTitle }));
  await waitFor(async () => (await hash()).startsWith(`#/team/${space.id}/chat?session=${chat.id}`), '点对话标题没有进到这段对话');

  await openDetail(space, emp);
  await press(page.getByRole('button', { name: /^查看全部/ }));
  await press(page.locator('tr[data-run-id]', { hasText: issue.identifier }).first().getByRole('link', { name: title }));
  await waitFor(async () => (await hash()) === `#/team/${space.id}/issues/${issue.id}`, '点任务标题没有进到任务详情');
});

test(acc.case('D-332', '指令改了没保存就离开会先问，保存后按钮旁写「已保存」'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id, { instructions: 'acc 原文' });

  await openDetail(space, emp);
  await press(page.getByRole('tab', { name: '能力', exact: true }));
  const box = page.getByRole('textbox', { name: '指令', exact: true });
  await box.fill('acc 改过');
  await press(page.getByRole('tab', { name: '概览', exact: true }));
  await press(page.getByRole('button', { name: '继续编辑', exact: true }));
  assert.equal(await page.getByRole('tab', { name: '指令', exact: true }).getAttribute('aria-selected'), 'true', '点「继续编辑」后离开了指令页');
  assert.equal(await box.inputValue(), 'acc 改过', '点「继续编辑」后改的内容没了');

  await press(page.getByRole('button', { name: '保存', exact: true }));
  await seen(page.getByRole('status').getByText('已保存', { exact: true }), '保存后按钮旁没有「已保存」');
  await waitFor(async () => (await must('GET', `/team/v1/employees/${emp.id}`, { token: me.token })).instructions === 'acc 改过', '没有保存到服务端');

  await box.fill('acc 不要了');
  await press(page.getByRole('tab', { name: '概览', exact: true }));
  await press(page.getByRole('button', { name: '放弃修改', exact: true }));
  await waitFor(
    async () => (await page.getByRole('tab', { name: '概览', exact: true }).getAttribute('aria-selected')) === 'true',
    '点「放弃修改」后没有切到概览',
  );
  await press(page.getByRole('tab', { name: '能力', exact: true }));
  await waitFor(async () => (await page.getByRole('textbox', { name: '指令', exact: true }).inputValue()) === 'acc 改过', '放弃后指令不是保存过的内容');
});

test(acc.case('D-333', '新建时头像不预设：没选头像时创建按不了并写明「选好头像后才能创建」；选一张后建出来的头像就是它，Skills 能直接勾'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const skill = await must('POST', `/team/v1/spaces/${space.id}/skills`, { token: me.token, body: { name: accName('skill'), content: '# acc' } });
  const name = accName('emp');

  await openEmployees(space);
  await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
  const trigger = page.getByRole('button', { name: '更换头像', exact: true });
  await trigger.waitFor();
  assert.equal(await trigger.locator('[data-avatar]').count(), 0, '新建时头像已经预设好了');
  await page.getByLabel('名称', { exact: true }).fill(name);
  await seen(page.getByText('选好头像后才能创建', { exact: true }), '没选头像时没有写原因');
  assert.equal(await page.getByRole('button', { name: '创建', exact: true }).isDisabled(), true, '没选头像也能点创建');
  await press(trigger);
  const pop = page.locator('[data-avatar-popover]');
  await seen(pop.locator('[data-avatar-preview]').getByText('还没选头像', { exact: true }), '头像弹层里没有写还没选');
  await press(pop.locator('[role="tabpanel"] button').first());
  const preset = await trigger.locator('[data-avatar-preset]').getAttribute('data-avatar-preset');
  assert.ok(preset, '选了一张后头像没有换成它');
  assert.equal(await page.getByRole('button', { name: '创建', exact: true }).isDisabled(), false, '选好头像后创建还是按不了');
  await page.getByRole('group', { name: 'Skills', exact: true }).getByRole('switch', { name: new RegExp(skill.name) }).check();
  await press(page.getByRole('button', { name: '创建', exact: true }));
  const id = await employeeIdFromHash(space);
  const emp = await must('GET', `/team/v1/employees/${id}`, { token: me.token });
  aiUsers.push(emp.username);
  assert.equal(emp.avatar, `preset:${preset}`, '建好后的头像不是选中的那张');
  assert.deepEqual(emp.skills.map((s) => s.id), [skill.id], '建好后没有挂上勾选的 skill');

  await press(page.getByRole('tab', { name: '能力', exact: true }));
  await press(page.getByRole('tab', { name: 'Skill', exact: true }));
  await seen(page.getByRole('region', { name: 'Skill', exact: true }).getByText(skill.name, { exact: true }), '详情 Skills 页签没有这个 skill');
});

test(acc.case('D-334', '详情标题区只有名字、状态、描述；模型、所有者、谁能用、近 7 天、工号在属性栏，带 › 的行点了去对应页签'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id);

  await openDetail(space, emp);
  const head = page.locator('header', { has: page.getByRole('heading', { name: emp.name, level: 2 }) });
  await seen(head.getByText('空闲', { exact: true }), '名字旁没有「空闲」');
  await seen(head.getByRole('button', { name: '分配任务', exact: true }), '「分配任务」不在标题区');
  for (const text of [`Claude Code · ${TEAM_MODEL}`, `所有者：${emp.owner_name}`]) {
    assert.equal(await head.getByText(text, { exact: true }).count(), 0, `标题区还有「${text}」`);
  }
  assert.equal(await head.getByText(/^更新于 /).count(), 0, '标题区还有更新时间');

  const props = page.getByRole('region', { name: '属性', exact: true });
  await seen(props.getByText(`Claude Code · ${TEAM_MODEL}`, { exact: true }), '属性栏没有「Claude Code · 模型」');
  const text = await props.innerText();
  const order = ['状态', '所有者', '模型', '思考强度', '谁能用', '近 7 天', '创建时间', '全部设置'].map((l) => text.indexOf(l));
  assert.ok(order.every((i, k) => i >= 0 && (k === 0 || i > order[k - 1])), `属性栏的行不对：${text}`);
  for (const old of ['引擎', '并发上限', '记忆', 'SSH 工具', '文档工具', '允许管理员工']) {
    assert.ok(!text.includes(old), `属性栏还有「${old}」一行`);
  }
  await seen(props.getByText(emp.owner_name, { exact: true }), '属性栏「所有者」不是我');
  await seen(props.getByText('0 次', { exact: true }), '「近 7 天」没写「0 次」');
  await seen(props.getByText(`· 工号 ${emp.number}`, { exact: true }), '创建时间后面没有工号');

  const caps = page.getByRole('region', { name: '能力', exact: true });
  await seen(caps.getByText('未挂', { exact: true }), '「能力」里 Skills 没写「未挂」');
  const tools = [['memory_enabled', '记忆'], ['ssh_enabled', 'SSH'], ['docs_enabled', '文档'], ['allow_manage_employees', '管理员工']]
    .filter(([k]) => emp[k]).map(([, l]) => l).join(' · ') || '无';
  await seen(caps.getByText(tools, { exact: true }), `「能力」里工具没写「${tools}」`);

  const selected = (name) => page.getByRole('tab', { name, exact: true }).getAttribute('aria-selected');
  await press(props.getByRole('button', { name: `Claude Code · ${TEAM_MODEL}` }));
  assert.equal(await selected('常规'), 'true', '点「模型」没到「设置 → 常规」');
  await press(caps.getByRole('button', { name: tools, exact: true }));
  assert.equal(await selected('工具'), 'true', '点「工具」没到「能力 → 工具」');
  await press(props.getByRole('button', { name: '全部设置', exact: true }));
  assert.equal(await selected('常规'), 'true', '点「全部设置」没到「设置 → 常规」');
  await press(props.getByRole('button', { name: '仅自己' }));
  assert.equal(await selected('谁能用'), 'true', '点「谁能用」没到「设置 → 谁能用」');
  await seen(page.getByRole('heading', { name: '谁能用', exact: true }), '「设置 → 谁能用」页里那一组不叫「谁能用」');
  assert.equal(await page.getByText('Access', { exact: true }).count(), 0, '页面上还有英文「Access」');
});

test(acc.case('D-340', '名称和团队空间里已有的数字员工（含已归档）重名时，新建和改名都标红、按不了'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const old = await createEmployee(me.token, space.id);
  await must('POST', `/team/v1/employees/${old.id}/archive`, { token: me.token });
  const other = await createEmployee(me.token, space.id);
  const taken = `这个团队空间里已经有叫「${old.name}」的数字员工了，换个名字吧。`;

  await openEmployees(space);
  await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
  const nameInput = page.getByLabel('名称', { exact: true });
  await nameInput.fill(old.name);
  await seen(page.getByText(taken, { exact: true }), '名称框下没有写重名');
  assert.equal(await nameInput.getAttribute('aria-invalid'), 'true', '名称框没有标成出错');
  await seen(page.getByText('名称重复，改一下才能创建', { exact: true }), '底栏没有写为什么按不了');
  const submit = page.getByRole('button', { name: '创建', exact: true });
  assert.equal(await submit.isDisabled(), true, '重名时还能点创建');
  const name = accName('emp');
  await nameInput.fill(name);
  await waitFor(async () => !(await submit.isDisabled()), '换了名字后创建还是按不了');
  await press(submit);
  const id = await employeeIdFromHash(space);
  aiUsers.push((await must('GET', `/team/v1/employees/${id}`, { token: me.token })).username);

  await openDetail(space, other);
  await press(page.getByRole('tab', { name: '设置', exact: true }));
  await page.getByLabel('名称', { exact: true }).fill(old.name);
  await seen(page.getByText(taken, { exact: true }), '改名重名时名称框下没有写原因');
  await seen(page.getByText('名称重复，改一下才会保存', { exact: true }), '改名重名时页顶没有写「改一下才会保存」');
  await page.waitForTimeout(2_500);
  assert.equal((await must('GET', `/team/v1/employees/${other.id}`, { token: me.token })).name, other.name, '重名的名字被存上了');
});

test(acc.case('D-346', '名称只差大小写、首尾空格也算重名，输入时当场标红'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const old = await createEmployee(me.token, space.id);

  await openEmployees(space);
  await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
  const nameInput = page.getByLabel('名称', { exact: true });
  await nameInput.fill(` ${old.name.toUpperCase()} `);
  await seen(page.getByText(`这个团队空间里已经有叫「${old.name.toUpperCase()}」的数字员工了，换个名字吧。`, { exact: true }), '大写名字没有当场提示重名');
  assert.equal(await page.getByRole('button', { name: '创建', exact: true }).isDisabled(), true, '大写重名时还能点创建');
  await press(page.getByRole('button', { name: '取消', exact: true }));
});

test(acc.case('D-347', '指令改了没保存就离开，确认框按 Ctrl+Enter 是「继续编辑」'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id, { instructions: 'acc 原文' });

  await openDetail(space, emp);
  await press(page.getByRole('tab', { name: '能力', exact: true }));
  const box = page.getByRole('textbox', { name: '指令', exact: true });
  await box.fill('acc 改过');
  await press(page.getByRole('tab', { name: '概览', exact: true }));
  const dialog = page.getByRole('alertdialog');
  await seen(dialog.getByRole('button', { name: '继续编辑', exact: true }), '没有弹出未保存确认框');
  await page.keyboard.press('Control+Enter');
  await waitFor(async () => (await dialog.count()) === 0, '按 Ctrl+Enter 后确认框没关');
  assert.equal(await page.getByRole('tab', { name: '指令', exact: true }).getAttribute('aria-selected'), 'true', 'Ctrl+Enter 后离开了指令页');
  assert.equal(await box.inputValue(), 'acc 改过', 'Ctrl+Enter 后改的内容没了');
  await press(page.getByRole('tab', { name: '概览', exact: true }));
  await press(dialog.getByRole('button', { name: '放弃修改', exact: true }));
  await waitFor(
    async () => (await page.getByRole('tab', { name: '概览', exact: true }).getAttribute('aria-selected')) === 'true',
    '点「放弃修改」后没有切到概览',
  );
});

test(acc.case('D-345', '归档的数字员工：列表工作负载写「—」、页头个数跟页签走；详情有归档横幅，点「恢复」就恢复'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id);
  await must('POST', `/team/v1/employees/${emp.id}/archive`, { token: me.token });

  await openEmployees(space);
  await press(page.getByRole('tab', { name: /^已归档/ }));
  const row = page.getByRole('row').filter({ hasText: emp.name });
  await seen(row.getByText('—', { exact: true }), '已归档这一行的工作负载不是「—」');
  assert.equal(await row.getByText('空闲', { exact: true }).count(), 0, '已归档这一行还写「空闲」');
  await seen(page.getByText('1 个', { exact: true }), '「已归档」页签下页头个数不是 1 个');
  await press(page.getByRole('tab', { name: /^全部/ }));
  await seen(page.getByText('0 个', { exact: true }), '「全部」页签下页头个数没跟着变成 0 个');

  await openDetail(space, emp);
  await seen(page.getByText('已归档：不能被分配或 @，历史记录保留。', { exact: true }), '详情没有归档横幅');
  await press(page.getByRole('button', { name: '恢复', exact: true }));
  await waitFor(async () => !(await must('GET', `/team/v1/employees/${emp.id}`, { token: me.token })).archived_at, '点「恢复」后服务端还是归档');
  await seen(page.getByRole('button', { name: '分配任务', exact: true }), '恢复后没有「分配任务」');
  assert.equal(await page.getByText('已归档：不能被分配或 @，历史记录保留。', { exact: true }).count(), 0, '恢复后横幅还在');
});

test(acc.case('D-344', '设置页签自动存，常规和谁能用各存各的；MCP 在「能力 → MCP」按条用 JSON 添加'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id);
  const name = accName('emp');

  await openDetail(space, emp);
  await press(page.getByRole('tab', { name: '设置', exact: true }));
  await page.getByLabel('名称', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '保存', exact: true }).count(), 0, '设置页有「保存」按钮');
  assert.equal(await page.getByText('MCP 配置', { exact: true }).count(), 0, '设置页签里还有 MCP 配置');
  await page.getByLabel('名称', { exact: true }).fill(name);
  assert.equal(await page.getByText(/项改动未保存/).count(), 0, '设置页还有「N 项改动未保存」');
  await waitFor(async () => (await must('GET', `/team/v1/employees/${emp.id}`, { token: me.token })).name === name,
    '改名没有自动存到服务端', 15_000);
  await seen(page.getByRole('status').getByText('已保存', { exact: true }), '存好后页顶没有「已保存」');
  await press(page.getByRole('tab', { name: '谁能用', exact: true }));
  await press(page.getByRole('radio', { name: '整个团队空间', exact: true }));
  const saved = await waitFor(async () => {
    const e = await must('GET', `/team/v1/employees/${emp.id}`, { token: me.token });
    return e.access === 'space' ? e : null;
  }, '「谁能用」没有自动存到服务端', 15_000);
  assert.equal(saved.name, name, '存「谁能用」时把名称冲掉了');
  await seen(page.getByRole('status').getByText('已保存', { exact: true }), '「谁能用」存好后页顶没有「已保存」');

  await press(page.getByRole('tab', { name: '能力', exact: true }));
  await press(page.getByRole('tab', { name: 'MCP', exact: true }));
  const mcpName = accName('mcp');
  await press(page.getByRole('region', { name: 'MCP', exact: true }).getByRole('button', { name: '添加', exact: true }));
  await press(page.getByRole('menuitem', { name: '新建 MCP Server' }));
  const mcp = page.getByRole('dialog', { name: '添加 MCP Server' });
  await mcp.getByLabel('名称', { exact: true }).fill(mcpName);
  await press(mcp.getByRole('tab', { name: 'JSON', exact: true }));
  await mcp.getByLabel('配置 JSON', { exact: true }).fill('{"command":"echo"}');
  await press(mcp.getByRole('button', { name: '添加', exact: true }));
  await mcp.waitFor({ state: 'hidden' });
  await waitFor(async () => {
    const doc = (await must('GET', `/team/v1/employees/${emp.id}`, { token: me.token })).mcp_config ?? {};
    return JSON.stringify(doc.mcpServers?.[mcpName] ?? doc[mcpName]) === '{"command":"echo"}';
  }, '用 JSON 添加的 MCP 没有保存到服务端');
});

test(acc.case('D-2005', '详情顶部页签是概览 / 工作 / 能力 / 工位 / 设置，能力和设置各有左侧小导航，Skill / MCP 各是一个列表、不带说明'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id);

  await openDetail(space, emp);
  const top = page.locator('nav[role="tablist"]', { has: page.getByRole('tab', { name: '概览', exact: true }) });
  const sub = page.locator('nav[role="tablist"][aria-orientation="vertical"]');
  const names = async (loc) => (await loc.getByRole('tab').allInnerTexts()).map((t) => t.trim());
  assert.deepEqual(await names(top), ['概览', '工作', '能力', '工位', '设置'], '顶部页签不对');

  await press(top.getByRole('tab', { name: '能力', exact: true }));
  assert.deepEqual(await names(sub), ['指令', 'Skill', 'MCP', '工具'], '「能力」的小导航不对');
  assert.equal(await sub.getByRole('tab', { name: '指令', exact: true }).getAttribute('aria-selected'), 'true', '点「能力」没有停在「指令」');

  await press(sub.getByRole('tab', { name: 'Skill', exact: true }));
  await seen(page.getByRole('region', { name: 'Skill', exact: true }), '没有「Skill」列表');
  assert.equal(await page.getByRole('region', { name: /团队空间 Skill|工位自带/ }).count(), 0, 'Skill 页还分成了几块');
  assert.equal(await page.getByText(/暂时不用可以停用|工位里本来就有的 Skill|改动从下一次运行生效/).count(), 0, 'Skill 页上还有说明');

  await press(sub.getByRole('tab', { name: 'MCP', exact: true }));
  await seen(page.getByRole('region', { name: 'MCP', exact: true }), '没有「MCP」列表');
  assert.equal(await page.getByRole('region', { name: /MCP Server|工位自带/ }).count(), 0, 'MCP 页还分成了几块');
  assert.equal(await page.getByText(/可能含令牌|分配给它后可以单独停用|只读；和上面同名/).count(), 0, 'MCP 页上还有说明');
  assert.equal(await page.getByRole('region', { name: 'MCP', exact: true }).getByRole('button', { name: '更多操作', exact: true }).count(), 0,
    'MCP 页上还有「⋯」整段 JSON 入口');

  await press(top.getByRole('tab', { name: '设置', exact: true }));
  assert.deepEqual(await names(sub), ['常规', '谁能用', '环境变量', 'SSH 主机', '改动记录'], '「设置」的小导航不对');
  assert.equal(await sub.getByRole('tab', { name: '常规', exact: true }).getAttribute('aria-selected'), 'true', '点「设置」没有停在「常规」');
  await page.getByLabel('名称', { exact: true }).waitFor();
  for (const name of ['记忆', 'SSH 工具', '文档工具', '允许管理员工']) {
    assert.equal(await page.getByRole('switch', { name, exact: true }).count(), 0, `「常规」里还有「${name}」开关`);
  }
  assert.equal(await page.getByRole('radio', { name: '整个团队空间', exact: true }).count(), 0, '「常规」里还有「谁能用」');

  await press(top.getByRole('tab', { name: '能力', exact: true }));
  await press(sub.getByRole('tab', { name: '工具', exact: true }));
  for (const name of ['记忆', 'SSH 工具', '文档工具', '允许管理员工']) {
    await seen(page.getByRole('switch', { name, exact: true }), `「能力 → 工具」里没有「${name}」开关`);
  }
});

test(acc.case('D-462', '已归档的数字员工能删除：确认框写着将释放多少磁盘，删掉后「已归档」里也没有'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id);
  await must('POST', `/team/v1/employees/${emp.id}/archive`, { token: me.token });

  await openEmployees(space);
  await press(page.getByRole('tab', { name: /^已归档/ }));
  const row = page.getByRole('row').filter({ hasText: emp.name });
  await press(row.getByRole('button', { name: '更多操作', exact: true }));
  const items = (await page.getByRole('menu').getByRole('menuitem').allInnerTexts()).map((t) => t.trim());
  assert.deepEqual(items.slice(-1), ['删除'], `已归档员工的菜单最后一项不是「删除」，实际：${items.join(' / ')}`);
  await press(page.getByRole('menuitem', { name: '删除', exact: true }));
  const confirmBox = page.getByRole('alertdialog');
  await seen(confirmBox.getByText(/删除后不可恢复：服务器上它的会话记录、记忆、工作区和项目代码会全部清掉/), '确认框没写清删除的后果');
  await seen(confirmBox.getByText(/将释放约 .+ 磁盘空间。/), '确认框没写将释放多少磁盘');
  await press(confirmBox.getByRole('button', { name: '删除', exact: true }));
  await row.waitFor({ state: 'detached' });
  // 节点上已经删了，收尾只删控制面的 AI 账号
  aiUsers.splice(aiUsers.indexOf(emp.username), 1);
  cleanups.push(() => admin('admin_operator_delete', { name: emp.username }));
  const listed = await must('GET', `/team/v1/spaces/${space.id}/employees?include_archived=true`, { token: me.token });
  assert.ok(!listed.some((e) => e.id === emp.id), '服务端「已归档」列表里还有它');
  assert.equal((await api('GET', `/team/v1/employees/${emp.id}`, { token: me.token })).status, 404, '服务端还能读到它的详情');
});

/** 给数字员工派一个任务并马上停掉运行，等它结束（D-691 要一次已结束的运行）。 */
async function cancelledRun(token, spaceId, emp) {
  const issue = await must('POST', `/team/v1/spaces/${spaceId}/issues`, {
    token, body: { title: accName('issue'), assignee_type: 'employee', assignee_id: emp.id },
  });
  await waitFor(async () => {
    const runs = await must('GET', `/team/v1/issues/${issue.id}/runs`, { token });
    for (const r of runs) {
      if (!['completed', 'failed', 'cancelled'].includes(r.status)) await api('POST', `/team/v1/runs/${r.id}/cancel`, { token });
    }
    return runs.length > 0 && runs.every((r) => ['completed', 'failed', 'cancelled'].includes(r.status));
  }, '派给它的运行停不下来', 60_000);
  return issue;
}

const rowOf = (name) => page.getByRole('row').filter({ hasText: name });
const columnHeaders = async () => (await page.getByRole('columnheader').allInnerTexts()).map((t) => t.trim());
const rowNames = async () => (await page.getByRole('row').allInnerTexts()).slice(1);

test(acc.case('D-690', '员工详情「工作」页签列出派给它的任务，只有列表视图'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id);
  const mine = await must('POST', `/team/v1/spaces/${space.id}/issues`, {
    token: me.token, body: { title: accName('work'), status: 'backlog', assignee_type: 'employee', assignee_id: emp.id, suppress_run: true },
  });
  const other = await must('POST', `/team/v1/spaces/${space.id}/issues`, { token: me.token, body: { title: accName('other'), status: 'backlog' } });

  await openDetail(space, emp);
  const tabs = (await page.getByRole('tab').allInnerTexts()).map((t) => t.trim());
  assert.equal(tabs[tabs.indexOf('概览') + 1], '工作', `「概览」后面不是「工作」，实际：${tabs.join(' / ')}`);
  await press(page.getByRole('tab', { name: '工作', exact: true }));
  await seen(page.getByText(mine.title, { exact: true }), '「已分配」里没有派给它的任务', 15_000);
  assert.equal(await page.getByText(other.title, { exact: true }).count(), 0, '「已分配」里出现了没派给它的任务');
  assert.equal(await page.getByRole('button', { name: /^视图：/ }).count(), 0, '「工作」里还有视图下拉');
  await press(page.getByRole('tab', { name: '已创建', exact: true }));
  await seen(page.getByText('没有已创建的任务', { exact: true }), '「已创建」空的时候没写「没有已创建的任务」', 15_000);
});

test(acc.case('D-691', '员工列表有最近活跃、运行次数、7 天走势，表头能排序，「显示」里能开创建时间列'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const base = accName('emp');
  const a = await createEmployee(me.token, space.id, { name: `${base}-a` });
  const b = await createEmployee(me.token, space.id, { name: `${base}-b` });
  await cancelledRun(me.token, space.id, a);
  await page.evaluate((id) => localStorage.removeItem(`team.employees.view.${id}`), space.id);

  await openEmployees(space);
  const headers = await columnHeaders();
  for (const h of ['最近活跃', '运行次数', '活动（7 天）']) assert.ok(headers.includes(h), `表头没有「${h}」，实际：${headers.join(' / ')}`);
  assert.ok(!headers.includes('创建时间'), '「创建时间」默认就显示了');
  await waitFor(async () => (await rowOf(a.name).locator('[data-column="runs"]').innerText()).trim() === '1', 'A 的运行次数不是 1');
  assert.equal((await rowOf(a.name).locator('[data-column="lastActive"]').innerText()).trim(), '今天', 'A 的最近活跃不是「今天」');
  assert.ok((await rowOf(a.name).locator('[data-testid="sparkline"] rect').count()) > 1, 'A 的走势里没有柱子');
  assert.equal((await rowOf(b.name).locator('[data-column="lastActive"]').innerText()).trim(), '30 天内无活动', 'B 的最近活跃不对');
  assert.equal((await rowOf(b.name).locator('[data-column="runs"]').innerText()).trim(), '0', 'B 的运行次数不是 0');
  assert.ok((await rowNames())[0].includes(a.name), '默认排序时跑过的 A 不在最前');

  const nameHeader = page.getByRole('columnheader', { name: '数字员工' });
  await press(nameHeader.getByRole('button'));
  assert.equal(await nameHeader.getAttribute('aria-sort'), 'ascending', '点表头后不是按名称升序');
  assert.ok((await rowNames())[0].includes(a.name), '按名称升序时 A 不在最前');
  await press(nameHeader.getByRole('button'));
  assert.ok((await rowNames())[0].includes(b.name), '再点一次没有变成降序');

  await press(page.getByRole('button', { name: '显示', exact: true }));
  await press(page.getByRole('switch', { name: '创建时间', exact: true }));
  await page.keyboard.press('Escape');
  await waitFor(async () => (await columnHeaders()).includes('创建时间'), '打开后表头没有「创建时间」');
  await openDetail(space, a);
  await openEmployees(space);
  assert.ok((await columnHeaders()).includes('创建时间'), '重开页面后「创建时间」列又没了');
});

test(acc.case('D-692', '员工列表搜索认拼音首字母，模型筛选带个数、筛了跳到「全部」'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const a = await createEmployee(me.token, space.id, { description: '代码审查员' });
  const b = await createEmployee(me.token, space.id, { model: 'acc-other-model' });

  await openEmployees(space);
  await seen(rowOf(b.name), '列表里没有 B');
  const search = page.getByLabel('搜索数字员工', { exact: true });
  await search.fill('dmsc');
  await waitFor(async () => (await rowOf(b.name).count()) === 0, '按拼音首字母搜，B 还在');
  await seen(rowOf(a.name), '按描述的拼音首字母 dmsc 搜不到 A');
  await search.fill('');

  await press(page.getByRole('button', { name: '模型', exact: true }));
  const option = page.getByRole('option', { name: new RegExp(TEAM_MODEL) });
  assert.match((await option.innerText()).trim(), /1$/, '「模型」筛选里这项的个数不是 1');
  await press(option);
  await page.keyboard.press('Escape');
  await waitFor(async () => (await rowOf(b.name).count()) === 0, '按模型筛选后 B 还在');
  await seen(rowOf(a.name), '按模型筛选后 A 不见了');
  assert.equal(await page.getByRole('tab', { name: /^全部/ }).getAttribute('aria-selected'), 'true', '筛选后没有跳到「全部」');
  await press(page.getByRole('tab', { name: /^我的/ }));
  await seen(rowOf(b.name), '回到「我的」后筛选没清空');
  await seen(rowOf(a.name), '回到「我的」后 A 不见了');
});

test(acc.case('D-2202', '员工列表「所有者」筛选是同款选人列表：有头像、带个数'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id);
  await openEmployees(space);
  await seen(rowOf(emp.name), '列表里没有这名数字员工');
  await press(page.getByRole('button', { name: '所有者', exact: true }));
  const list = page.getByRole('listbox', { name: '所有者' });
  await list.waitFor();
  const mine = list.locator(`[role="option"][data-value="${me.userId}"]`);
  await mine.locator('[data-avatar]').waitFor();
  assert.match((await mine.innerText()).trim(), /1$/, '我那一行右边的个数不是 1');
  await press(mine);
  await page.keyboard.press('Escape');
  await list.waitFor({ state: 'detached' });
  assert.match(await page.getByRole('button', { name: '所有者', exact: true }).innerText(), /1/, '筛选按钮上没写 1');
  await seen(rowOf(emp.name), '按自己筛选后这名数字员工不见了');

  // 同一排的「引擎」筛选点开也是同款列表
  await press(page.getByRole('button', { name: '引擎', exact: true }));
  const engines = page.getByRole('listbox', { name: '引擎' });
  await engines.waitFor();
  assert.equal((await engines.getByRole('option').first().innerText()).trim(), '全部引擎', '「引擎」列表第一项不是「全部引擎」');
  await page.keyboard.press('Escape');
  await engines.waitFor({ state: 'detached' });
});

test(acc.case('D-693', '员工列表多选后批量归档、批量恢复'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emps = [await createEmployee(me.token, space.id), await createEmployee(me.token, space.id)];
  const archivedOnServer = async () =>
    (await must('GET', `/team/v1/spaces/${space.id}/employees?include_archived=true`, { token: me.token }))
      .filter((e) => emps.some((x) => x.id === e.id) && e.archived_at).length;

  await openEmployees(space);
  await seen(rowOf(emps[1].name), '列表里没有第二名员工');
  await page.getByRole('checkbox', { name: '全选', exact: true }).check();
  const bar = page.getByRole('toolbar', { name: '批量操作' });
  await seen(bar.getByText('已选 2 项', { exact: true }), '全选后底部没有「已选 2 项」');
  await press(bar.getByRole('button', { name: '归档', exact: true }));
  const confirmBox = page.getByRole('alertdialog');
  await seen(confirmBox.getByText('归档 2 名数字员工？', { exact: true }), '确认框标题不是「归档 2 名数字员工？」');
  await press(confirmBox.getByRole('button', { name: '归档', exact: true }));
  await waitFor(async () => (await archivedOnServer()) === 2, '批量归档后服务端不是两名都归档');
  await bar.waitFor({ state: 'detached' });

  await press(page.getByRole('tab', { name: /^已归档/ }));
  await seen(rowOf(emps[0].name), '「已归档」里没有它们');
  await page.getByRole('checkbox', { name: '全选', exact: true }).check();
  await press(bar.getByRole('button', { name: '恢复', exact: true }));
  await waitFor(async () => (await archivedOnServer()) === 0, '批量恢复后服务端还有归档的');
});

test(acc.case('D-694', '员工真跑完一个任务后，概览用量卡写成功率 100% 和平均耗时'), { skip: !WEEKLY && '每周档' }, async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id, { access: 'space' });
  const issue = await must('POST', `/team/v1/spaces/${space.id}/issues`, {
    token: me.token,
    body: { title: accName('usage'), assignee_type: 'employee', assignee_id: emp.id, description: 'Reply with a one-line comment saying OK on this issue, then stop.' },
  });
  const run = await waitFor(async () => {
    const [r] = await must('GET', `/team/v1/issues/${issue.id}/runs`, { token: me.token });
    return r && ['completed', 'failed', 'cancelled'].includes(r.status) ? r : null;
  }, '运行 8 分钟内没结束', 480_000);
  assert.equal(run.status, 'completed', `运行没成功：${JSON.stringify(run).slice(0, 300)}`);

  await openDetail(space, emp);
  const card = page.getByRole('region', { name: '用量', exact: true });
  const stat = (label) => card.getByText(label, { exact: true }).locator('..');
  await seen(stat('成功率'), '用量卡里没有「成功率」', 15_000);
  await waitFor(async () => (await stat('成功率').innerText()).includes('100%'), '成功率不是 100%');
  assert.equal(await stat('成功率').getAttribute('title'), '成功率按成功和失败的运行计算，不包含已停止的运行。', '成功率的悬停说明不对');
  assert.ok(!(await stat('平均耗时').innerText()).includes('—'), '平均耗时还是「—」');
});

test(acc.case('D-695', '开场建议在设置页能预览，对话空状态里能点「自定义开场建议」过去改'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id);
  const defaults = ['你能帮我做什么？', '建议第一个任务', '推荐一个操作'];
  const startChat = async () => {
    await go(page, `#/team/${space.id}/chat`);
    await press(page.getByRole('button', { name: '新建对话', exact: true }).first());
    await press(page.getByRole('listbox', { name: '新建对话' }).getByRole('option', { name: emp.name }));
  };

  await startChat();
  for (const label of defaults) await seen(page.getByRole('button', { name: label, exact: true }), `新对话里没有默认建议「${label}」`, 15_000);
  await press(page.getByRole('button', { name: '自定义开场建议', exact: true }));
  await waitFor(async () => (await hash()).startsWith(`#/team/${space.id}/employees/${emp.id}`), '没有进到这名员工的详情页');
  assert.equal(await page.getByRole('tab', { name: '设置', exact: true }).getAttribute('aria-selected'), 'true', '没有落在「设置」页签');
  const preview = page.getByRole('group', { name: '新对话预览' });
  for (const label of defaults) await seen(preview.getByText(label, { exact: true }), `预览里没有默认建议「${label}」`);

  const label = accName('starter');
  await press(page.getByRole('button', { name: /添加开场建议/ }));
  await page.getByLabel('简短标题').fill(label);
  assert.equal(await preview.getByText(label, { exact: true }).count(), 0, '只填了标题预览就换了');
  await page.getByLabel('完整提示词').fill('acc-开场建议提示词');
  await seen(preview.getByText(label, { exact: true }), '填完整后预览没换成这一条');
  await waitFor(async () => (await must('GET', `/team/v1/employees/${emp.id}`, { token: me.token })).starters?.length === 1, '开场建议没有自动存到服务端', 15_000);

  await startChat();
  await seen(page.getByRole('button', { name: label, exact: true }), '新对话里没有刚写的建议', 15_000);
  for (const d of defaults) assert.equal(await page.getByRole('button', { name: d, exact: true }).count(), 0, `新对话里还有默认建议「${d}」`);
});

test(acc.case('D-600', '员工概览「进行中」每行能停一次运行，「⋯」里「停止全部运行」确认后把剩下的都停掉'), { skip: !WEEKLY && '每周档' }, async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  // 并发 1：第一条在跑（sleep），第二条排在后面
  const emp = await createEmployee(me.token, space.id, {
    access: 'space', max_concurrent: 1, instructions: '收到任务后先在 shell 里执行 sleep 600，然后只回复 OK。',
  });
  const issues = [];
  for (let i = 0; i < 2; i += 1) {
    issues.push(await must('POST', `/team/v1/spaces/${space.id}/issues`, {
      token: me.token, body: { title: accName('issue'), status: 'todo', assignee_type: 'employee', assignee_id: emp.id },
    }));
  }
  const activeRuns = async () => (await must('GET', `/team/v1/spaces/${space.id}/runs?employee_id=${emp.id}&status=active`, { token: me.token }));
  await waitFor(async () => (await activeRuns()).length === 2, '两条运行没有都进入进行中', 60_000);

  await openDetail(space, emp);
  const now = page.getByRole('region', { name: '进行中', exact: true });
  const stops = now.getByRole('button', { name: '停止运行', exact: true });
  await waitFor(async () => (await stops.count()) === 2, '「进行中」两行没有各带一个「停止运行」按钮');
  assert.equal(await page.getByRole('region', { name: '最近完成', exact: true }).getByRole('button', { name: '停止运行' }).count(), 0,
    '「最近完成」里不该有停止按钮');
  // 排队的那条排在最后；停掉它，执行记录不弹
  await press(stops.last());
  await waitFor(async () => (await stops.count()) === 1, '停掉一条后「进行中」没有少一行');
  assert.equal(await page.getByRole('dialog', { name: /执行记录/ }).count(), 0, '点停止却打开了执行记录');

  await press(page.locator('header').getByRole('button', { name: '更多操作', exact: true }));
  await press(page.getByRole('menuitem', { name: '停止全部运行', exact: true }));
  const confirmBox = page.getByRole('alertdialog');
  await seen(confirmBox.getByText(/将停止 1 个进行中的运行。/), '确认框没写停几个进行中的运行');
  await press(confirmBox.getByRole('button', { name: '停止全部运行', exact: true }));
  await seen(now.getByText('现在没有在跑的工作。', { exact: true }), '停止全部运行后「进行中」没有清空', 30_000);
  assert.deepEqual(await activeRuns(), [], '服务端还有进行中的运行');
  for (const issue of issues) {
    const runs = await must('GET', `/team/v1/issues/${issue.id}/runs`, { token: me.token });
    assert.ok(runs.length && runs.every((r) => r.status === 'cancelled'), `${issue.identifier} 的运行没有都停掉：${runs.map((r) => r.status)}`);
  }
  // 没有进行中的运行了，菜单里不再有这一项
  await press(page.locator('header').getByRole('button', { name: '更多操作', exact: true }));
  const items = (await page.getByRole('menu').getByRole('menuitem').allInnerTexts()).map((s) => s.trim());
  assert.ok(!items.includes('停止全部运行'), `没有运行了菜单里还有「停止全部运行」：${items.join(' / ')}`);
  await page.keyboard.press('Escape');
});

test(acc.case('D-1110', '空间所有者在数字员工「能力 → 工具」打开「允许管理员工」自动存，详情属性栏「工具」一行跟着写上「管理员工」'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id);
  assert.equal(emp.allow_manage_employees, false, '新建的数字员工默认应关着');

  await openDetail(space, emp);
  await press(page.getByRole('tab', { name: '能力', exact: true }));
  await press(page.getByRole('tab', { name: '工具', exact: true }));
  const sw = page.getByRole('switch', { name: '允许管理员工', exact: true });
  await sw.waitFor();
  assert.equal(await sw.isDisabled(), false, '空间所有者改不了「允许管理员工」');
  assert.equal(await sw.getAttribute('aria-checked'), 'false', '开关一开始应关着');
  await press(sw);
  await waitFor(
    async () => (await must('GET', `/team/v1/employees/${emp.id}`, { token: me.token })).allow_manage_employees === true,
    '开关没有自动存到服务端',
    15_000,
  );
  await seen(page.getByRole('status').getByText('已保存', { exact: true }), '存好后页顶没有「已保存」');

  await press(page.getByRole('tab', { name: '概览', exact: true }));
  await seen(page.getByRole('region', { name: '能力', exact: true }).getByText(/管理员工/), '详情属性栏「工具」一行没有「管理员工」');
});

test(acc.case('D-1111', '不是空间管理员的人，在自己那名数字员工的「能力 → 工具」看到「允许管理员工」是灰的'), async () => {
  const me = await login(USER, PASSWORD);
  const boss = await tmpAccount();
  const space = await createSpace(boss.token);
  await addMember(boss.token, space.id, me.userId);
  const emp = await createEmployee(me.token, space.id);

  await openDetail(space, emp);
  await press(page.getByRole('tab', { name: '能力', exact: true }));
  await press(page.getByRole('tab', { name: '工具', exact: true }));
  const sw = page.getByRole('switch', { name: '允许管理员工', exact: true });
  await sw.waitFor();
  assert.equal(await sw.isDisabled(), true, '普通成员能改「允许管理员工」');
  await seen(page.getByText('只有团队空间的 owner / admin 能改这个开关。', { exact: true }), '没写只有 owner / admin 能改');
  // 改同页别的开关保存，「允许管理员工」不动
  const memory = (await must('GET', `/team/v1/employees/${emp.id}`, { token: me.token })).memory_enabled;
  await press(page.getByRole('switch', { name: '记忆', exact: true }));
  const saved = await waitFor(async () => {
    const e = await must('GET', `/team/v1/employees/${emp.id}`, { token: me.token });
    return e.memory_enabled !== memory ? e : null;
  }, '「记忆」开关没有自动存到服务端', 15_000);
  await seen(page.getByRole('status').getByText('已保存', { exact: true }), '存好后页顶没有「已保存」');
  assert.equal(saved.allow_manage_employees, false, '普通成员的自动存改动了开关');
});

test(acc.case('D-1112', '数字员工「能力 → 工具」的四个开关都贴卡片右边缘'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id);

  await openDetail(space, emp);
  await press(page.getByRole('tab', { name: '能力', exact: true }));
  await press(page.getByRole('tab', { name: '工具', exact: true }));
  const card = page.getByRole('region', { name: '工具', exact: true }).locator(':scope > div').last();
  await card.waitFor();
  const cardRight = (await card.boundingBox()).x + (await card.boundingBox()).width;
  for (const name of ['记忆', 'SSH 工具', '文档工具', '允许管理员工']) {
    const sw = page.getByRole('switch', { name, exact: true });
    await sw.waitFor();
    const b = await sw.boundingBox();
    const gap = cardRight - (b.x + b.width);
    assert.ok(gap >= 0 && gap < 24, `「${name}」开关没贴卡片右边缘，离右边框 ${Math.round(gap)}px`);
  }
});

test(acc.case('D-1300', '打开不存在的数字员工 / 小队详情，页面写「未找到」并给「返回列表」，不弹错误提示'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);

  await go(page, `#/team/${space.id}/employees/acc-no-such-employee`);
  await seen(page.getByText('未找到该数字员工', { exact: true }), '员工详情没写「未找到该数字员工」');
  assert.equal(await page.getByRole('tab', { name: '概览', exact: true }).count(), 0, '不存在的员工还画出了详情页签');
  await press(page.getByRole('button', { name: '返回数字员工列表', exact: true }));
  await waitFor(async () => (await hash()) === `#/team/${space.id}/employees`, '点「返回数字员工列表」没回到列表');

  await go(page, `#/team/${space.id}/squads/acc-no-such-squad`);
  await seen(page.getByText('未找到该小队', { exact: true }), '小队详情没写「未找到该小队」');
  await press(page.getByRole('button', { name: '返回小队列表', exact: true }));
  await waitFor(async () => (await hash()) === `#/team/${space.id}/squads`, '点「返回小队列表」没回到列表');
});

test(acc.case('D-1900', '普通成员打开别人「仅自己」的数字员工详情，页面写「你没有访问该数字员工的权限」并给「返回列表」'), async () => {
  const me = await login(USER, PASSWORD);
  const boss = await tmpAccount();
  const space = await createSpace(boss.token);
  await addMember(boss.token, space.id, me.userId);
  const emp = await createEmployee(boss.token, space.id, { access: 'private' });

  await go(page, `#/team/${space.id}/employees/${emp.id}`);
  await seen(page.getByText('你没有访问该数字员工的权限', { exact: true }), '员工详情没写「你没有访问该数字员工的权限」');
  assert.equal(await page.getByText('未找到该数字员工', { exact: true }).count(), 0, '无权查看被写成了「未找到」');
  assert.equal(await page.getByRole('tab', { name: '概览', exact: true }).count(), 0, '无权查看的员工还画出了详情页签');
  await press(page.getByRole('button', { name: '返回数字员工列表', exact: true }));
  await waitFor(async () => (await hash()) === `#/team/${space.id}/employees`, '点「返回数字员工列表」没回到列表');
});

test(acc.case('D-1301', '员工详情「⋯」里点「复制」，进到预填好的表单：标题「复制 X」、名称加「（副本）」、有说明；创建后原员工不变'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id, { description: 'acc-复制描述', instructions: 'acc-复制指令' });

  await openDetail(space, emp);
  await press(page.locator('header').getByRole('button', { name: '更多操作', exact: true }));
  await press(page.getByRole('menu').getByRole('menuitem', { name: '复制', exact: true }));
  await seen(page.getByText(`复制 ${emp.name}`, { exact: true }), '没有进到「复制 X」表单');
  await seen(page.getByText('指令、Skills 和访问设置会被复制。环境变量和 MCP 配置不会复制。', { exact: true }), '表单没有复制范围说明');
  assert.equal(await page.getByText('从空白开始', { exact: true }).count(), 0, '复制还停在起点页');
  assert.equal(await page.getByLabel('名称', { exact: true }).inputValue(), `${emp.name}（副本）`, '名称没有加「（副本）」');
  assert.equal(await page.getByLabel('描述', { exact: true }).inputValue(), 'acc-复制描述', '描述没有带过来');
  assert.equal(await page.getByLabel('指令', { exact: true }).innerText(), 'acc-复制指令', '指令没有带过来');

  await ensureAvatar();
  await press(page.getByRole('button', { name: '创建', exact: true }));
  const id = await employeeIdFromHash(space);
  const copy = await must('GET', `/team/v1/employees/${id}`, { token: me.token });
  aiUsers.push(copy.username);
  assert.notEqual(id, emp.id, '创建出来的还是原员工');
  assert.equal(copy.name, `${emp.name}（副本）`);
  assert.equal(copy.instructions, 'acc-复制指令');
  const origin = await must('GET', `/team/v1/employees/${emp.id}`, { token: me.token });
  assert.equal(origin.name, emp.name, '原员工被改了');
});

test(acc.case('D-1302', '员工列表搜不到时写出搜索词；已归档里搜不到、归档为空各有各的说法'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  await createEmployee(me.token, space.id);

  await openEmployees(space);
  const query = 'acc-不存在的员工';
  await page.getByLabel('搜索数字员工', { exact: true }).fill(query);
  await seen(page.getByText('无匹配项', { exact: true }), '搜不到时没有「无匹配项」');
  await seen(page.getByText(`没有数字员工匹配“${query}”。`, { exact: true }), '没有回显搜索词');

  await press(page.getByRole('tab', { name: /^已归档/ }));
  await seen(page.getByText(`没有已归档的数字员工匹配“${query}”。`, { exact: true }), '已归档里搜不到没写搜索词');
  await page.getByLabel('搜索数字员工', { exact: true }).fill('');
  await seen(page.getByText('还没有已归档的数字员工。', { exact: true }), '已归档为空没写「还没有已归档的数字员工」');
});

test(acc.case('D-1303', '我没权限调用的数字员工：详情顶栏「对话」灰着、点了提示原因，没有「分配任务」'), async () => {
  const me = await login(USER, PASSWORD);
  const member = await tmpAccount();
  const space = await createSpace(me.token);
  await addMember(me.token, space.id, member.userId);
  // 成员建的私有员工：我是空间所有者能看到，但不能调用
  const emp = await createEmployee(member.token, space.id);
  assert.equal((await must('GET', `/team/v1/employees/${emp.id}`, { token: me.token })).can_invoke, false, '前置：我不该能调用它');

  await openDetail(space, emp);
  const header = page.locator('header');
  const chat = header.getByRole('button', { name: '对话', exact: true });
  await chat.waitFor();
  assert.equal(await chat.getAttribute('aria-disabled'), 'true', '「对话」没有标成不可用');
  assert.equal(await header.getByRole('button', { name: '分配任务', exact: true }).count(), 0, '没权限还有「分配任务」');
  await press(chat);
  await seen(page.getByText('你没有权限与该数字员工对话。', { exact: true }), '点「对话」没有提示原因');
  assert.ok(!(await hash()).includes('/chat'), '点灰着的「对话」还是跳走了');
});

test(acc.case('D-1304', '新建页左栏有三个示例，点示例直接起草；起草中点「停止」，这一轮被放弃、话回到输入框'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);

  await openEmployees(space);
  await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
  const group = page.getByRole('group', { name: '试试这些示例' });
  for (const text of ['审查前端 Pull Request', '研究竞品并整理结论', '帮助团队规划和撰写项目']) {
    await seen(group.getByRole('button', { name: text, exact: true }), `示例里没有「${text}」`);
  }

  await press(group.getByRole('button', { name: '审查前端 Pull Request', exact: true }));
  await seen(page.getByText(/已等待 \d+ 秒|正在更新草稿/), '起草中没有等待提示');
  await press(page.getByRole('button', { name: '停止', exact: true }));
  const idea = page.getByRole('complementary', { name: '继续和 AI 调整' }).getByLabel('对 AI 说', { exact: true });
  await waitFor(async () => (await idea.inputValue()) === '审查前端 Pull Request', '停止后话没有回到输入框');
  assert.equal(await page.getByLabel('名称', { exact: true }).inputValue(), '', '停止后右栏名称被填了');
  assert.deepEqual(await must('GET', `/team/v1/spaces/${space.id}/employees/draft-sessions`, { token: me.token }), [], '被放弃的一轮留下了草稿');
});

test(acc.case('D-1525', '手填的新建表单：取消后再进还是刚才填的，创建后清掉'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const name = accName('emp');
  const fresh = async () => {
    await openEmployees(space);
    await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
    await page.getByLabel('名称', { exact: true }).waitFor();
  };

  await fresh();
  await page.getByLabel('名称', { exact: true }).fill(name);
  await page.getByLabel('指令', { exact: true }).fill('acc 只审不改');
  await press(page.getByRole('button', { name: '取消', exact: true }));
  await fresh();
  assert.equal(await page.getByLabel('名称', { exact: true }).inputValue(), name, '再进空白表单，名称没有恢复');
  assert.equal(await page.getByLabel('指令', { exact: true }).innerText(), 'acc 只审不改', '再进空白表单，指令没有恢复');
  await ensureAvatar();
  await press(page.getByRole('button', { name: '创建', exact: true }));
  const id = await employeeIdFromHash(space);
  aiUsers.push((await must('GET', `/team/v1/employees/${id}`, { token: me.token })).username);

  await fresh();
  assert.equal(await page.getByLabel('名称', { exact: true }).inputValue(), '', '创建成功后表单里还留着上一份草稿');
  await press(page.getByRole('button', { name: '取消', exact: true }));
});

/** 生成 size×size 的随机像素 PNG（压不小，用来造超过 256 KB 的图）。 */
function noisePng(size) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const raw = Buffer.alloc((size * 3 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    for (let i = 1; i <= size * 3; i += 1) raw[y * (size * 3 + 1) + i] = Math.floor(Math.random() * 256);
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(raw, { level: 0 })), chunk('IEND', Buffer.alloc(0))]);
}

test(acc.case('D-1526', '头像上传先裁剪：关闭不改头像，保存后用裁好的图，大图也能传'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const png = noisePng(360);
  assert.ok(png.length > 256 * 1024, `造出来的图只有 ${png.length} 字节`);

  await openEmployees(space);
  await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
  await ensureAvatar();
  const face = page.getByRole('button', { name: '更换头像', exact: true }).locator('[data-avatar]');
  await face.waitFor();
  const before = await face.getAttribute('data-avatar-preset');
  const pick = () => page.getByTestId('avatar-file').setInputFiles({ name: 'acc-avatar.png', mimeType: 'image/png', buffer: png });

  await pick();
  const dialog = page.getByRole('dialog', { name: '编辑头像' });
  await seen(dialog, '选完图片没有弹出「编辑头像」');
  await seen(dialog.locator('[data-avatar-crop-view] img'), '裁剪框里没有图片');
  await press(dialog.getByRole('button', { name: '关闭', exact: true }));
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await face.getAttribute('data-avatar-preset'), before, '关闭裁剪框后头像变了');

  await pick();
  await seen(dialog.locator('[data-avatar-crop-view] img'), '再次选图后裁剪框里没有图片');
  await press(dialog.getByRole('button', { name: '保存', exact: true }));
  await dialog.waitFor({ state: 'detached' });
  await seen(face.locator('img[src^="data:image/"]'), '保存后头像没有换成裁好的图');
  await page.getByLabel('名称', { exact: true }).fill(accName('emp'));
  await press(page.getByRole('button', { name: '创建', exact: true }));
  const id = await employeeIdFromHash(space);
  const emp = await must('GET', `/team/v1/employees/${id}`, { token: me.token });
  aiUsers.push(emp.username);
  assert.ok(emp.avatar.startsWith('data:image/'), `服务端头像不是图片：${emp.avatar.slice(0, 30)}`);
  assert.ok(emp.avatar.length < 256 * 1024, '存下来的不是裁小后的图');
});

test(acc.case('D-1982', '头像弹层：停在一张预设上先在顶部预览，点了才换；建好后存的是这张；详情页点头像看大图'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  await openEmployees(space);
  await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
  const trigger = page.getByRole('button', { name: '更换头像', exact: true });
  await trigger.waitFor();
  // 先换到海猫的一张，保证接下来停在命运石之门的 Kurisu 上之前不是她
  await press(trigger);
  const pop = page.locator('[data-avatar-popover]');
  const tabs = (await pop.getByRole('tab').allTextContents()).map((s) => s.trim());
  assert.deepEqual(tabs.slice(0, 3), ['机器人', '命运石之门', '海猫鸣泣之时'], `系列页签顺序不对：${tabs.join(' / ')}`);
  await press(pop.getByRole('tab', { name: '机器人', exact: true }));
  await seen(pop.getByRole('button', { name: 'DeepSeek', exact: true }), '机器人页签里没有 DeepSeek');
  await press(pop.getByRole('tab', { name: '海猫鸣泣之时', exact: true }));
  await press(pop.getByRole('button', { name: 'Battler', exact: true }));
  await pop.waitFor({ state: 'detached' });
  assert.equal(await trigger.locator('[data-avatar]').getAttribute('data-avatar-preset'), 'umineko/battler', '点 Battler 后头像没换成他');

  await press(trigger);
  await press(pop.getByRole('tab', { name: '命运石之门', exact: true }));
  const kurisu = pop.getByRole('button', { name: 'Kurisu', exact: true });
  await kurisu.hover();
  const preview = pop.locator('[data-avatar-preview]');
  await seen(preview.getByText('Kurisu', { exact: true }), '停在 Kurisu 上顶部预览没换成她');
  await seen(preview.getByText('命运石之门', { exact: true }), '预览里没写所属系列');
  assert.equal(await trigger.locator('[data-avatar]').getAttribute('data-avatar-preset'), 'umineko/battler', '只是停在上面头像就换了');
  await press(kurisu);
  await pop.waitFor({ state: 'detached' });
  assert.equal(await trigger.locator('[data-avatar]').getAttribute('data-avatar-preset'), 'steins-gate/kurisu', '点 Kurisu 后头像没换成她');

  await page.getByLabel('名称', { exact: true }).fill(accName('emp'));
  await press(page.getByRole('button', { name: '创建', exact: true }));
  const id = await employeeIdFromHash(space);
  const emp = await must('GET', `/team/v1/employees/${id}`, { token: me.token });
  aiUsers.push(emp.username);
  assert.equal(emp.avatar, 'preset:steins-gate/kurisu', '建好后服务端存的不是选中的那张');

  await press(page.getByRole('button', { name: '查看大图', exact: true }));
  const zoom = page.locator('[data-avatar-zoom] [data-avatar]');
  await seen(zoom, '点详情页头像没有弹出大图');
  const box = await zoom.boundingBox();
  assert.equal(Math.round(box.width), 256, `大图不是 256px：${box.width}`);
  await page.keyboard.press('Escape');
  await zoom.waitFor({ state: 'detached' });
});

/** 圆角 / 边长：圆角方形约 0.22，圆是 0.5 */
const radiusRatio = (locator) => locator.evaluate((el) => parseFloat(getComputedStyle(el).borderTopLeftRadius) / el.getBoundingClientRect().width);

test(acc.case('D-1983', '头像形状：数字员工和真人都是圆角方形'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id, { avatar: 'preset:steins-gate/okabe' });
  await go(page, `#/team/${space.id}/employees/${emp.id}`);
  const empFace = page.getByRole('button', { name: '查看大图', exact: true }).locator('[data-avatar="employee"]');
  await seen(empFace, '员工详情标题区没有员工头像');
  const empRatio = await radiusRatio(empFace);
  assert.ok(empRatio > 0.15 && empRatio < 0.3, `数字员工头像不是圆角方形：圆角 / 边长 = ${empRatio}`);

  // 真人：团队空间成员名册里我的头像
  await go(page, `#/settings?space=${space.id}&team=members`);
  const meFace = page.getByRole('tabpanel', { name: '成员', exact: true }).locator('[data-avatar="member"]').first();
  await seen(meFace, '成员名册里没有真人头像');
  const meRatio = await radiusRatio(meFace);
  assert.ok(meRatio > 0.15 && meRatio < 0.3, `成员名册里真人头像不是圆角方形：圆角 / 边长 = ${meRatio}`);
});

test(acc.case('D-1989', 'Solo 设置·通用的资料卡：编辑弹窗里点头像只有上传，选图先裁剪，保存后服务端和侧栏账号头像都换成裁好的图；资料卡头像是圆角方形，左下角账号头像是圆形'), async () => {
  const me = await login(USER, PASSWORD);
  const profile = () => must('GET', '/team/v1/me/profile', { token: me.token });
  const original = (await profile()).avatar;
  const editDialog = page.getByRole('alertdialog', { name: '编辑个人资料' });
  const openEdit = async () => {
    await go(page, '#/settings?tab=general');
    await press(page.getByRole('button', { name: '编辑名字和头像', exact: true }));
    await seen(editDialog, '点资料卡头像没有弹出「编辑个人资料」');
  };
  try {
    await openEdit();
    await press(editDialog.getByRole('button', { name: '更换头像', exact: true }));
    const pop = page.locator('[data-avatar-popover]');
    await seen(pop.getByText('上传图片', { exact: true }), '资料编辑的头像弹层没有「上传图片」');
    assert.equal(await pop.getByRole('tablist').count(), 0, '资料编辑的头像弹层出现了头像库');
    await page.keyboard.press('Escape');

    await page.getByTestId('avatar-file').setInputFiles({ name: 'acc-me.png', mimeType: 'image/png', buffer: noisePng(64) });
    const crop = page.getByRole('dialog', { name: '编辑头像' });
    await seen(crop.locator('[data-avatar-crop-view] img'), '选完图片没有弹出裁剪框');
    await press(crop.getByRole('button', { name: '保存', exact: true }));
    await crop.waitFor({ state: 'detached' });
    await seen(editDialog.locator('[data-avatar="member"] img[src^="data:image/"]'), '裁剪后编辑弹窗里的头像没有换成裁好的图');
    await press(editDialog.getByRole('button', { name: '保存', exact: true }));
    await editDialog.waitFor({ state: 'detached' });
    const saved = (await profile()).avatar;
    assert.ok(saved.startsWith('data:image/') && saved !== original, '保存后服务端的头像没有换成新图');

    const card = page.getByRole('button', { name: '编辑名字和头像', exact: true }).locator('[data-avatar="member"]');
    await seen(card.locator('img[src^="data:image/"]'), '资料卡上的头像没有换成新图');
    await go(page, '#/cc-agent/new');
    const sidebar = page.getByRole('link', { name: /^设置，当前用户/ }).locator('[data-avatar="member"]');
    await seen(sidebar.locator('img[src^="data:image/"]'), '侧栏底部的账号头像没有换成新图');
    const sidebarRatio = await radiusRatio(sidebar);
    assert.ok(sidebarRatio >= 0.5, `左下角账号头像不是圆形：圆角 / 边长 = ${sidebarRatio}`);
    await go(page, '#/settings?tab=general');
    const cardRatio = await radiusRatio(card);
    assert.ok(cardRatio > 0.15 && cardRatio < 0.3, `资料卡头像不是圆角方形：圆角 / 边长 = ${cardRatio}`);
  } finally {
    // 公用账号：没有头像就在界面里恢复默认（本机副本跟着清掉），原来有头像就经接口写回去
    if (!original) {
      await openEdit();
      await press(editDialog.getByRole('button', { name: '更换头像', exact: true }));
      const reset = page.locator('[data-avatar-popover]').getByText('恢复默认', { exact: true });
      if (await reset.count()) await press(reset);
      await press(editDialog.getByRole('button', { name: '保存', exact: true }));
      await editDialog.waitFor({ state: 'detached' });
    }
    await must('PATCH', '/team/v1/me/profile', { token: me.token, body: { avatar: original } });
  }
});

test(acc.case('D-1527', '选 Skill 的两处列表：新建表单和「添加 Skill」弹窗都能按名称、说明搜'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const mk = (name, description) => must('POST', `/team/v1/spaces/${space.id}/skills`, { token: me.token, body: { name, description, content: '# acc' } });
  const [a, b] = [accName('skillaaa'), accName('skillbbb')];
  const wordA = accName('descaaa');
  await mk(a, wordA);
  await mk(b, accName('descbbb'));

  await openEmployees(space);
  await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
  const group = page.getByRole('group', { name: 'Skills', exact: true });
  const box = page.getByRole('textbox', { name: '搜索 skill…', exact: true });
  await group.getByRole('switch', { name: new RegExp(b) }).waitFor();
  await group.getByRole('switch', { name: new RegExp(a) }).check();
  await box.fill(b);
  await seen(group.getByRole('switch', { name: new RegExp(b) }), '搜名称后目标 skill 不见了');
  assert.equal(await group.getByRole('switch', { name: new RegExp(a) }).count(), 0, '搜名称后别的 skill 还在');
  await box.fill('acc-不存在的词');
  await seen(page.getByText('没有匹配的 skill。', { exact: true }), '没命中时没写「没有匹配的 skill。」');
  await box.fill('');
  assert.equal(await group.getByRole('switch', { name: new RegExp(a) }).getAttribute('aria-checked'), 'true', '搜索期间已勾选的 skill 丢了');
  await press(page.getByRole('button', { name: '取消', exact: true }));

  const emp = await createEmployee(me.token, space.id);
  await openDetail(space, emp);
  await press(page.getByRole('tab', { name: '能力', exact: true }));
  await press(page.getByRole('tab', { name: 'Skill', exact: true }));
  await press(page.getByRole('button', { name: '添加 Skill', exact: true }).first());
  const dialog = page.getByRole('dialog', { name: '添加 Skill' });
  await dialog.getByRole('textbox', { name: '搜索 skill…', exact: true }).fill(wordA);
  await seen(dialog.getByText(a, { exact: true }), '按说明搜，目标 skill 不见了');
  assert.equal(await dialog.getByText(b, { exact: true }).count(), 0, '按说明搜后别的 skill 还在');
});

test(acc.case('D-1528', '运行页签：每行一出现就带任务编号和标题（不逐个取任务），行能键盘聚焦并回车打开执行记录'), { skip: !WEEKLY && '每周档' }, async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id, { access: 'space', instructions: '只回复 OK，不做别的。' });
  const project = await must('POST', `/team/v1/spaces/${space.id}/projects`, { token: me.token, body: { title: accName('proj') } });
  await must('POST', `/team/v1/projects/${project.id}/resources`, {
    token: me.token,
    body: { kind: 'awb', ref: { source: 'git', git_url: 'https://acc-unreachable.invalid/acc/broken.git' } },
  });
  const title = accName('issue');
  const issue = await must('POST', `/team/v1/spaces/${space.id}/issues`, {
    token: me.token,
    body: { title, status: 'todo', project_id: project.id, assignee_type: 'employee', assignee_id: emp.id },
  });
  let run;
  const deadline = Date.now() + 300_000;
  while (Date.now() < deadline) {
    const runs = await must('GET', `/team/v1/issues/${issue.id}/runs`, { token: me.token });
    run = runs.find((r) => ['completed', 'failed', 'cancelled'].includes(r.status));
    if (run) break;
    await new Promise((r) => setTimeout(r, 2_000));
  }
  assert.ok(run, '运行没有结束');

  const issueFetches = [];
  const onRequest = (req) => { if (req.method() === 'GET' && new URL(req.url()).pathname === `/team/v1/issues/${issue.id}`) issueFetches.push(req.url()); };
  page.on('request', onRequest);
  try {
    await openDetail(space, emp);
    await press(page.getByRole('button', { name: /^查看全部/ }));
    const tableRow = page.locator(`tr[data-run-id="${run.id}"]`);
    await seen(tableRow, '「运行」页签没有这条运行', 15_000);
    const text = await tableRow.innerText();
    assert.ok(text.includes(issue.identifier) && text.includes(title), `这一行没有任务编号和标题：${text}`);
    assert.deepEqual(issueFetches, [], '运行页签还在逐个请求任务');
    await tableRow.focus();
    assert.ok(await tableRow.evaluate((el) => document.activeElement === el), '运行行不能被键盘聚焦');
    await page.keyboard.press('Enter');
    await seen(page.getByRole('dialog', { name: /执行记录/ }), '聚焦后按回车没有打开执行记录');
    await page.keyboard.press('Escape');
  } finally {
    page.off('request', onRequest);
  }
});

test(acc.case('D-1529', '执行记录：搜索只剩命中的步骤，类型过滤可多选并记在本机'), { skip: !WEEKLY && '每周档' }, async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id, {
    access: 'space',
    instructions: '收到任务后依次在 shell 里各执行一次：echo acc-needle-1，再执行 echo acc-other-2；然后只回复 OK。',
  });
  const issue = await must('POST', `/team/v1/spaces/${space.id}/issues`, {
    token: me.token, body: { title: accName('issue'), status: 'todo', assignee_type: 'employee', assignee_id: emp.id },
  });
  let run;
  const deadline = Date.now() + 480_000;
  while (Date.now() < deadline) {
    const runs = await must('GET', `/team/v1/issues/${issue.id}/runs`, { token: me.token });
    run = runs.find((r) => ['completed', 'failed', 'cancelled'].includes(r.status));
    if (run) break;
    await new Promise((r) => setTimeout(r, 3_000));
  }
  assert.equal(run?.status, 'completed', `运行没成功：${run?.status ?? '没结束'}`);

  const openRecord = async () => {
    await openDetail(space, emp);
    await press(page.getByRole('button', { name: /^查看全部/ }));
    await press(page.locator(`tr[data-run-id="${run.id}"]`).getByRole('button', { name: '查看记录' }));
    const dialog = page.getByRole('dialog', { name: /执行记录/ });
    await seen(dialog, '没有打开执行记录');
    await dialog.locator('[data-seq]').first().waitFor();
    return dialog;
  };
  const rowsOf = (dialog) => dialog.locator('[data-seq]').evaluateAll((els) => els.map((e) => ({ type: e.getAttribute('data-type'), text: e.textContent ?? '' })));

  let dialog = await openRecord();
  try {
    await dialog.getByRole('searchbox', { name: '搜索这次运行…' }).fill('acc-needle');
    await waitFor(async () => {
      const rows = await rowsOf(dialog);
      return rows.length > 0 && rows.every((r) => r.text.includes('acc-needle'));
    }, '搜索后还有不含关键词的步骤');
    await dialog.getByRole('searchbox', { name: '搜索这次运行…' }).fill('');

    await press(dialog.getByRole('button', { name: /^筛选/ }));
    await press(page.getByRole('menuitem', { name: '只看工具', exact: true }));
    await press(dialog.getByRole('button', { name: /^筛选/ }));
    await press(page.getByRole('menuitem', { name: '只看回复', exact: true }));
    await seen(dialog.getByRole('button', { name: /^筛选\s*2$/ }), '勾了两项后「筛选」上没有数字 2');
    await waitFor(async () => {
      const rows = await rowsOf(dialog);
      return rows.length > 0 && rows.every((r) => r.type === 'tool' || r.type === 'text');
    }, '只看工具 + 回复后还有别的类型');

    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    dialog = await openRecord();
    await seen(dialog.getByRole('button', { name: /^筛选\s*2$/ }), '关掉再打开，筛选没有记住');
  } finally {
    await press(dialog.getByRole('button', { name: /^筛选/ })).catch(() => {});
    await press(page.getByRole('menuitem', { name: '全部事件', exact: true })).catch(() => {});
  }
});

test(acc.case('D-1530', '设置页自动存：没有「保存」按钮，停手即存，名称为空不存，切页签不丢'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id);
  const name = accName('emp');
  const serverEmp = () => must('GET', `/team/v1/employees/${emp.id}`, { token: me.token });

  await openDetail(space, emp);
  await press(page.getByRole('tab', { name: '设置', exact: true }));
  const nameBox = page.getByLabel('名称', { exact: true });
  await nameBox.waitFor();
  assert.equal(await page.getByRole('button', { name: '保存', exact: true }).count(), 0, '设置页还有「保存」按钮');
  await nameBox.fill(name);
  assert.equal(await page.getByText(/项改动未保存/).count(), 0, '设置页还有「N 项改动未保存」');
  await waitFor(async () => (await serverEmp()).name === name, '停手后名称没有自动保存到服务端', 10_000);
  await seen(page.getByRole('status').getByText('已保存', { exact: true }), '存好后页顶没有「已保存」');

  await press(page.getByRole('radio', { name: '整个团队空间', exact: true }));
  await waitFor(async () => (await serverEmp()).access === 'space', '「谁能用」没有自动保存', 10_000);

  await nameBox.fill('');
  await seen(page.getByText('名称不能为空，填好后自动保存', { exact: true }), '名称为空时没有写原因');
  await page.waitForTimeout(2_500);
  assert.equal((await serverEmp()).name, name, '名称为空却存到了服务端');

  const renamed = accName('emp2');
  await nameBox.fill(renamed);
  await press(page.getByRole('tab', { name: '概览', exact: true })); // 没等到停手就切走
  assert.equal(await page.getByRole('alertdialog').count(), 0, '改完马上切页签弹出了「放弃修改」');
  await waitFor(async () => (await serverEmp()).name === renamed, '切页签前的改动没有补存', 10_000);
});

test(acc.case('D-1675', '新建数字员工的「指令」是富文本编辑器，Markdown 原样存'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const name = accName('emp');
  await openEmployees(space);
  await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
  await page.getByLabel('名称', { exact: true }).fill(name);
  await press(page.getByRole('radio', { name: 'Claude Code', exact: true }));
  const box = page.getByLabel('指令', { exact: true });
  await box.click();
  await page.keyboard.type('**acc 加粗**');
  await seen(box.locator('strong', { hasText: 'acc 加粗' }), '输入 **…** 后没有变成加粗字');
  await ensureAvatar();
  await press(page.getByRole('button', { name: '创建', exact: true }));
  const id = await employeeIdFromHash(space);
  const emp = await must('GET', `/team/v1/employees/${id}`, { token: me.token });
  aiUsers.push(emp.username);
  assert.equal(emp.instructions, '**acc 加粗**', '创建后服务端的指令不是输入的 Markdown');
});

test(acc.case('D-1805', '新建数字员工时模型和思考强度一开始就是具体值，没有「引擎默认」「默认」，换引擎后重新取新引擎目录里的'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const name = accName('emp');

  await openEmployees(space);
  await press(page.getByRole('button', { name: '新建数字员工', exact: true }));
  const modelButton = page.getByRole('button', { name: /^模型[:：]/ });
  const effort = page.getByRole('radiogroup', { name: '思考强度', exact: true });
  await seen(effort, '模型目录取回来后思考强度没有出现');
  assert.doesNotMatch(await modelButton.innerText(), /引擎默认/, '模型一栏还写着「引擎默认」');
  assert.equal(await effort.getByRole('radio', { name: '默认', exact: true }).count(), 0, '思考强度里还有「默认」');
  assert.equal(await effort.locator('[role="radio"][aria-checked="true"]').count(), 1, '思考强度没有选中推荐档');
  await press(modelButton);
  assert.equal(await page.getByText('引擎默认', { exact: true }).count(), 0, '模型下拉里还有「引擎默认」');
  await page.keyboard.press('Escape');

  await press(page.getByRole('radio', { name: 'Codex', exact: true }));
  await seen(effort, '换成 Codex 后思考强度没有出现');
  assert.equal(await effort.locator('[role="radio"][aria-checked="true"]').count(), 1, '换成 Codex 后思考强度没有选中推荐档');
  await page.getByLabel('名称', { exact: true }).fill(name);
  await ensureAvatar();
  await press(page.getByRole('button', { name: '创建', exact: true }));
  const id = await employeeIdFromHash(space);
  const emp = await must('GET', `/team/v1/employees/${id}`, { token: me.token });
  aiUsers.push(emp.username);
  assert.equal(emp.engine, 'codex');
  assert.ok(emp.model, '创建后服务端的模型是空的');
  assert.ok(emp.effort, '创建后服务端的思考强度是空的');
});

/** 按钮外框和里面头像的宽高差（px） */
const boxGap = (button) => button.evaluate((el) => {
  const b = el.getBoundingClientRect();
  const a = el.querySelector('[data-avatar]').getBoundingClientRect();
  return { w: Math.abs(b.width - a.width), h: Math.abs(b.height - a.height), top: Math.abs(b.top - a.top) };
});

test(acc.case('D-2001', '头像按钮和头像一样大：换头像、看大图、Solo 资料卡的按钮外框不比头像高，悬停遮罩不多出一条'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const emp = await createEmployee(me.token, space.id, { avatar: 'preset:steins-gate/kurisu' });
  const checks = [
    ['数字员工详情的查看大图按钮', `#/team/${space.id}/employees/${emp.id}`, page.getByRole('button', { name: '查看大图', exact: true })],
    ['Solo 资料卡的编辑名字和头像按钮', '#/settings?tab=general', page.getByRole('button', { name: '编辑名字和头像', exact: true })],
  ];
  for (const [where, hash, button] of checks) {
    await go(page, hash);
    await seen(button.locator('[data-avatar]'), `${where}里没有头像`);
    const gap = await boxGap(button);
    assert.ok(gap.w < 1 && gap.h < 1 && gap.top < 1, `${where}比头像大：宽差 ${gap.w}、高差 ${gap.h}、上沿差 ${gap.top}`);
  }
  // 资料编辑弹窗里的换头像按钮：外框和头像一样大，悬停遮罩也一样大
  await go(page, '#/settings?tab=general');
  await press(page.getByRole('button', { name: '编辑名字和头像', exact: true }));
  const editDialog = page.getByRole('alertdialog', { name: '编辑个人资料' });
  const trigger = editDialog.getByRole('button', { name: '更换头像', exact: true });
  await seen(trigger.locator('[data-avatar]'), '资料编辑弹窗里没有头像');
  const gap = await boxGap(trigger);
  assert.ok(gap.w < 1 && gap.h < 1 && gap.top < 1, `资料编辑弹窗的换头像按钮比头像大：宽差 ${gap.w}、高差 ${gap.h}、上沿差 ${gap.top}`);
  await trigger.hover();
  const overlay = await trigger.evaluate((el) => {
    const a = el.querySelector('[data-avatar]').getBoundingClientRect();
    const o = [...el.querySelectorAll('span')].find((s) => getComputedStyle(s).position === 'absolute')?.getBoundingClientRect();
    return o && { w: Math.abs(o.width - a.width), h: Math.abs(o.height - a.height) };
  });
  await press(editDialog.getByRole('button', { name: '取消', exact: true }));
  assert.ok(overlay, '悬停换头像按钮没有出现遮罩');
  assert.ok(overlay.w < 1 && overlay.h < 1, `悬停遮罩比头像大：宽差 ${overlay.w}、高差 ${overlay.h}`);
});

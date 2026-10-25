// Team · 对话：D-230 新建对话、开场建议、置顶 / 项目上下文 / 归档 / 删除；D-231 运行状态、排队编辑、停止、回复；
// D-358 空空间去创建数字员工；D-359 输入框底栏（+ 菜单、项目 chip、员工 · 引擎）；D-360 列表「回复中…」、回复上方「已工作」就地展开、回复用时与复制。
// 团队空间、数字员工、项目经控制面对外接口准备，收尾经接口删空间、删数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, test, USER, WEEKLY } from './desktop.mjs';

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

async function login(username, password) {
  const r = await api('POST', '/auth/login', { token: null, body: { username, password } });
  return { token: String(r.node_token), userId: String(r.user.id) };
}

/** 团队空间 + 一个「整个团队空间」可调用的数字员工；收尾先删空间，再删数字员工的 AI 账号。 */
async function spaceWithEmployee() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  let emp = null;
  cleanups.push(async () => {
    await api('DELETE', `/team/v1/spaces/${space.id}`);
    if (emp) {
      await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
      await admin('admin_operator_delete', { name: emp.username });
    }
  });
  emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', access: 'space' },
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

const input = () => page.getByRole('textbox', { name: '消息', exact: true });
const chatsOf = (space) => api('GET', `/team/v1/spaces/${space.id}/chats?status=all`);

/** 没有数字员工的团队空间；收尾删空间。 */
async function emptySpace() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

async function startChat(space, emp) {
  await go(page, `#/team/${space.id}/chat`);
  await press(page.getByRole('button', { name: '新建对话', exact: true }).first());
  await press(page.getByRole('listbox', { name: '新建对话' }).getByRole('option', { name: emp.name }));
}

async function sendText(text) {
  await input().fill(text);
  await press(page.getByRole('button', { name: '发送', exact: true }));
}

test(acc.case('D-230', '对话：新建选员工、开场建议只填输入框、置顶、项目上下文、归档横幅、删除'), async () => {
  const { space, emp } = await spaceWithEmployee();
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await startChat(space, emp);

  const starters = ['你能帮我做什么？', '建议第一个任务', '推荐一个操作'];
  for (const label of starters) await page.getByRole('button', { name: label, exact: true }).waitFor();
  await press(page.getByRole('button', { name: starters[0], exact: true }));
  assert.equal(await input().inputValue(), '你最擅长帮我做什么？请简要介绍。', '开场建议没有填进输入框');
  assert.deepEqual(await chatsOf(space), [], '点开场建议不该建出对话');

  await sendText('acc-你好');
  const chat = await until(async () => (await chatsOf(space))[0], '发送后服务端没有建出对话');
  const row = page.locator(`[data-chat-id="${chat.id}"]`);
  await row.waitFor();
  await page.locator('[data-role="user"]').getByText('acc-你好').waitFor();

  await row.getByRole('button', { name: /的更多操作$/ }).click(); // radix 菜单在 pointerdown 时打开并把页面其余部分设为 aria-hidden，用真实点击
  await press(page.getByRole('menuitem', { name: '置顶', exact: true }));
  await page.getByText('置顶', { exact: true }).first().waitFor();
  await until(async () => (await api('GET', `/team/v1/chats/${chat.id}`)).pinned, '置顶没有保存到服务端');

  await press(page.getByRole('button', { name: '添加', exact: true }));
  await press(page.getByRole('button', { name: '项目上下文', exact: true }));
  await press(page.getByRole('listbox', { name: '项目上下文' }).getByRole('option', { name: project.title }));
  await until(async () => (await api('GET', `/team/v1/chats/${chat.id}`)).project_id === project.id, '项目上下文没有挂上');

  await page.getByRole('button', { name: '对话操作', exact: true }).click(); // radix 菜单在 pointerdown 时打开并把页面其余部分设为 aria-hidden，用真实点击
  await press(page.getByRole('menuitem', { name: '归档', exact: true }));
  await page.getByText('对话已归档，只读。取消归档后可以继续发送。').waitFor();
  assert.ok(await input().isDisabled(), '归档后输入框应不可用');

  await press(page.getByRole('button', { name: /^已归档/ }));
  await page.locator(`[data-chat-id="${chat.id}"]`).getByRole('button', { name: /的更多操作$/ }).click(); // radix 菜单在 pointerdown 时打开并把页面其余部分设为 aria-hidden，用真实点击
  await press(page.getByRole('menuitem', { name: '删除', exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }));
  await page.locator(`[data-chat-id="${chat.id}"]`).waitFor({ state: 'detached' });
  assert.deepEqual(await chatsOf(space), [], '服务端还留着删掉的对话');
});

test(acc.case('D-231', '对话：运行状态条与执行记录、排队消息编辑回输入框、停止、收到回复'), weekly, async () => {
  const { space, emp } = await spaceWithEmployee();
  await startChat(space, emp);
  await sendText('先运行 `sleep 60` 再回复 OK');

  const status = page.getByRole('status', { name: '运行状态' });
  await status.waitFor({ timeout: 60_000 });
  await press(status.getByRole('button', { name: '查看详情', exact: true }));
  const dialog = page.getByRole('dialog', { name: new RegExp(`${emp.name} · 执行记录`) });
  await dialog.locator('[data-seq]').first().waitFor({ timeout: 180_000 });
  await press(dialog.getByRole('button', { name: '关闭', exact: true }));

  await sendText('acc 第二条');
  const queue = page.locator('[aria-label="排队中的消息"]');
  await queue.getByText('acc 第二条').waitFor();
  await press(queue.getByRole('button', { name: '编辑（放回输入框）', exact: true }));
  await until(async () => (await input().inputValue()) === 'acc 第二条', '排队消息没有回到输入框');
  await queue.waitFor({ state: 'detached' });

  await input().fill('');
  await press(page.getByRole('button', { name: '停止', exact: true }));
  await status.waitFor({ state: 'detached', timeout: 60_000 });
  await page.locator('[data-role="assistant"]').getByText('已停止。').waitFor({ timeout: 30_000 });

  await sendText('只回复 acc-pong');
  await page.locator('[data-role="assistant"]').getByText('acc-pong').waitFor({ timeout: 300_000 });
});

test(acc.case('D-358', '对话：空空间写明还没有数字员工，点「去创建数字员工」进新建页'), async () => {
  const space = await emptySpace();
  await go(page, `#/team/${space.id}/chat`);
  await page.getByText('这个空间还没有数字员工', { exact: true }).first().waitFor();
  await press(page.getByRole('button', { name: '新建对话', exact: true }).first());
  await page.getByRole('dialog').getByText('这个空间还没有数字员工', { exact: true }).waitFor();
  await press(page.getByRole('dialog').getByRole('button', { name: '去创建数字员工', exact: true }));
  await until(async () => page.url().includes(`/team/${space.id}/employees?new=1`), '没有进到新建数字员工页');
});

test(acc.case('D-359', '对话：输入框底栏是「+」菜单、项目 chip、员工 · 引擎和圆形发送钮'), async () => {
  const { space, emp } = await spaceWithEmployee();
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await startChat(space, emp);

  const placeholder = await input().getAttribute('placeholder');
  assert.match(placeholder, /^给 .+ 发消息…$/, `占位符应是单行「给 <员工> 发消息…」，实际 ${placeholder}`);
  const identity = page.locator('[data-chat-identity]');
  assert.equal((await identity.textContent()).replace(/\s/g, ''), `${emp.name}·ClaudeCode`.replace(/\s/g, ''), '底栏没有显示「员工名 · 引擎」');

  await press(page.getByRole('button', { name: '添加', exact: true }));
  await page.getByRole('button', { name: '附件', exact: true }).waitFor();
  await press(page.getByRole('button', { name: '项目上下文', exact: true }));
  await press(page.getByRole('listbox', { name: '项目上下文' }).getByRole('option', { name: project.title }));
  const chip = page.locator(`[data-chat-project="${project.id}"]`);
  await chip.getByText(project.title).waitFor();

  await sendText('acc-你好');
  const chat = await until(async () => (await chatsOf(space))[0], '发送后服务端没有建出对话');
  assert.equal(chat.project_id, project.id, '新对话没有带上选好的项目');
  await page.locator('[data-role="user"]').getByText('acc-你好').waitFor();
  await press(page.locator(`[data-chat-project="${project.id}"]`).getByRole('button', { name: '移除项目上下文', exact: true }));
  await until(async () => (await api('GET', `/team/v1/chats/${chat.id}`)).project_id === null, '移除项目上下文没有保存到服务端');
  await chip.waitFor({ state: 'detached' });
});

test(acc.case('D-360', '对话：列表行「回复中…」、回复上方「已工作」就地展开步骤、回复下方用时与复制'), weekly, async () => {
  const { space, emp } = await spaceWithEmployee();
  await startChat(space, emp);
  await sendText('先用命令行运行 `echo acc-step`，然后只回复 acc-done');
  const chat = await until(async () => (await chatsOf(space))[0], '发送后服务端没有建出对话');
  const row = page.locator(`[data-chat-id="${chat.id}"]`);
  await row.getByText('回复中…', { exact: true }).waitFor({ timeout: 60_000 });

  const reply = page.locator('[data-role="assistant"]').filter({ hasText: 'acc-done' });
  await reply.waitFor({ timeout: 300_000 });
  await reply.getByText(/^回复用时 /).waitFor();
  await reply.getByRole('button', { name: '复制回复', exact: true }).waitFor();
  await press(reply.getByRole('button', { name: /^已工作 / }));
  await reply.getByText(/echo acc-step/).first().waitFor({ timeout: 30_000 });
  assert.equal(await page.getByRole('dialog').count(), 0, '展开步骤不该弹窗');

  await row.getByText('acc-done').waitFor({ timeout: 30_000 });
  assert.equal(await row.getByText('回复中…', { exact: true }).count(), 0, '回复完列表行还在「回复中…」');
});


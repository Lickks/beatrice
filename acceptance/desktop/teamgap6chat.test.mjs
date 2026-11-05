// Team · 体验对齐 Multica 第六轮 · 对话输入框（桌面）：D-1720 ~ D-1727；D-2024 消息「添加到当前对话」与划词引用照 Solo。
// D-1720 输入框是富文本编辑器：Shift+Enter 换行、Enter 发送；D-1721 @ 提及；D-1722 / 选技能；
// D-1724 粘贴图片进待发条、发出去后图片在气泡外成组；D-1725 上传没传完发不出去；D-1727 切走再回来草稿（文字、提及、待发条上的图）还在。
// D-1728 不写（见用例清单）。对话里的图和文件照 Solo 走输入框上方的待发条，不嵌进正文。
// 粘贴用页面里构造的 ClipboardEvent（带 DataTransfer 里的 File），和系统剪贴板走同一段处理。
// 团队空间、数字员工、技能、对话经控制面对外接口准备，收尾删空间和数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, TEAM_MODEL, test, USER } from './desktop.mjs';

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

/** 空间 + 一个整个空间可调用的数字员工（挂一个技能）+ 一个对话 */
async function spaceWithChat() {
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
  emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, { body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' } });
  const skill = await api('POST', `/team/v1/spaces/${space.id}/skills`, { body: { name: accName('skill'), description: 'acc 技能', content: '# acc' } });
  await api('POST', `/team/v1/employees/${emp.id}/skills/add`, { body: { skill_ids: [skill.id] } });
  const chat = await api('POST', `/team/v1/spaces/${space.id}/chats`, { body: { employee_id: emp.id, title: accName('chat') } });
  return { space, emp, skill, chat };
}

const openChat = async (space, chat) => {
  await go(page, `#/team/${space.id}/chat?session=${chat.id}`);
  await input().waitFor();
};
const input = () => page.getByRole('textbox', { name: '消息', exact: true });
const sendButton = () => page.getByRole('button', { name: '发送', exact: true });
const messagesOf = async (chat) => (await api('GET', `/team/v1/chats/${chat.id}/messages?limit=50`)).messages.filter((m) => m.role === 'user');
const composer = () => page.locator('[data-chat-composer]');
const tray = (name) => composer().locator(`[data-chat-attachment-thumb="${name}"]`);
const remove = (name) => composer().getByRole('button', { name: `移除 ${name}`, exact: true });

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** 往输入框派发 paste：files 是 [{ name, type, base64? , size? }] */
function paste(files) {
  return input().evaluate(
    (el, files) => {
      const dt = new DataTransfer();
      for (const f of files) {
        const body = f.base64 ? Uint8Array.from(atob(f.base64), (c) => c.charCodeAt(0)) : new Uint8Array(f.size ?? 1);
        dt.items.add(new File([body], f.name, { type: f.type }));
      }
      el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
    },
    files,
  );
}
const png = (name) => ({ name, type: 'image/png', base64: PNG_B64 });

before(async () => {
  ({ page } = await app());
  me = await login(USER, PASSWORD);
});
after(async () => {
  const errors = [];
  for (const fn of cleanups) {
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

test(acc.case('D-1720', '对话输入框：Shift+Enter 换行不发送，Enter 发送；发出去的消息两行都在，输入框清空'), async () => {
  const { space, chat } = await spaceWithChat();
  await openChat(space, chat);
  await input().click();
  await page.keyboard.type('acc 第一行');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('acc 第二行');
  await page.waitForTimeout(500);
  assert.equal((await messagesOf(chat)).length, 0, 'Shift+Enter 竟然把消息发出去了');
  assert.ok((await input().textContent()).includes('acc 第二行'), '换行后输入框里没有第二行');
  await page.keyboard.press('Enter');
  const sent = await until(async () => (await messagesOf(chat))[0], 'Enter 没有发出消息');
  assert.match(sent.content, /acc 第一行[\s\S]*acc 第二行/);
  assert.equal(await input().textContent(), '', '发送后输入框没有清空');
  await page.locator('[data-role="user"]').getByText('acc 第二行').waitFor();
});

test(acc.case('D-1721', '对话输入框输入 @ → 弹出提及列表，选数字员工后输入框里是提及 chip；发送后消息里是 mention 链接，气泡里是 chip'), async () => {
  const { space, emp, chat } = await spaceWithChat();
  await openChat(space, chat);
  await input().click();
  await page.keyboard.type('acc 请 @');
  const list = page.getByRole('listbox', { name: '提及' });
  await list.waitFor();
  await press(list.getByRole('option', { name: new RegExp(emp.name) }));
  await input().locator('[data-mention="employee"]').waitFor();
  await press(sendButton());
  const sent = await until(async () => (await messagesOf(chat))[0], '带提及的消息没发出');
  assert.match(sent.content, new RegExp(`\\[@${emp.name}\\]\\(mention://employee/${emp.id}\\)`));
  await page.locator('[data-role="user"] [data-mention="employee"]').first().waitFor();
});

test(acc.case('D-1722', '对话输入框输入 / → 弹出技能列表，只列这个员工启用的技能；选中后是技能 chip，发送后消息里是 slash://skill 链接，气泡里显示 /技能名'), async () => {
  const { space, skill, chat } = await spaceWithChat();
  await openChat(space, chat);
  await input().click();
  await page.keyboard.type('/');
  const list = page.getByRole('listbox', { name: '选择技能' });
  await list.waitFor();
  await press(list.getByRole('option', { name: new RegExp(skill.name) }));
  await input().locator('[data-mention="skill"]').waitFor();
  assert.equal(await page.getByRole('listbox', { name: '选择技能' }).count(), 0, '选完技能列表没有收起');
  await page.keyboard.type('帮我看看');
  await press(sendButton());
  const sent = await until(async () => (await messagesOf(chat))[0], '带技能的消息没发出');
  assert.ok(sent.content.includes(`[/${skill.name}](slash://skill/${skill.id})`), `消息里没有技能链接：${sent.content}`);
  const chip = page.locator('[data-role="user"] [data-mention="skill"]').first();
  await chip.waitFor();
  assert.ok((await chip.textContent()).includes(`/${skill.name}`), '气泡里的技能 chip 没写 /技能名');
});

test(acc.case('D-1724', '粘贴图片后发送：待发条上是缩略图；发出去后气泡里这张图单独成组、在文字气泡上方，文字气泡里没有图；服务端消息附件 embedded 为 false'), async () => {
  const { space, chat } = await spaceWithChat();
  await openChat(space, chat);
  await input().click();
  await page.keyboard.type('acc 图在这');
  await paste([png('acc-send.png')]);
  await tray('acc-send.png').waitFor();
  await tray('acc-send.png').locator('[data-thumb="ready"]').waitFor();
  assert.equal(await input().locator('img').count(), 0, '粘贴的图不该嵌进输入框正文');
  await press(sendButton());
  const sent = await until(async () => (await messagesOf(chat))[0], '消息没发出');
  assert.ok(!sent.content.includes('attachment://'), `消息正文里不该有图片链接：${sent.content}`);
  assert.deepEqual(sent.attachments.map((a) => [a.filename, a.embedded]), [['acc-send.png', false]]);
  await tray('acc-send.png').waitFor({ state: 'detached' });
  const message = page.locator('[data-role="user"]').filter({ hasText: 'acc 图在这' });
  await message.waitFor();
  const images = message.locator('[data-user-images]');
  await images.locator('[data-attachment-id]').filter({ hasText: 'acc-send.png' }).waitFor();
  const text = message.getByText('acc 图在这', { exact: true });
  assert.equal(await text.locator('xpath=ancestor::*[@data-user-images]').count(), 0, '图和文字在同一个气泡里');
  const imagesBox = await images.boundingBox();
  const textBox = await text.boundingBox();
  assert.ok(imagesBox && textBox && imagesBox.y + imagesBox.height <= textBox.y + 1, '图片组不在文字气泡上方');
});

test(acc.case('D-1725', '对话输入框里有文件还在上传：发送钮不能点，按 Enter 也发不出去；传完待发条出现「移除 acc-big.bin」才能发送，消息带着这个文件'), async () => {
  const { space, chat } = await spaceWithChat();
  await openChat(space, chat);
  await input().click();
  await page.keyboard.type('acc 带大文件');
  await paste([{ name: 'acc-big.bin', type: 'application/octet-stream', size: 48 * 1024 * 1024 }]);
  await until(async () => sendButton().isDisabled(), '上传中发送钮还能点', 5_000);
  assert.equal(await remove('acc-big.bin').count(), 0, '还没传完待发条上就有了这个文件');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(500);
  assert.equal((await messagesOf(chat)).length, 0, '上传中按 Enter 把消息发出去了');
  await remove('acc-big.bin').waitFor({ timeout: 120_000 });
  await until(async () => !(await sendButton().isDisabled()), '传完后发送钮仍不可点');
  await press(sendButton());
  const sent = await until(async () => (await messagesOf(chat))[0], '消息没发出去', 20_000);
  assert.deepEqual(sent.attachments.map((a) => a.filename), ['acc-big.bin']);
});

test(acc.case('D-1727', '对话输入框里写了字、提及，并粘贴一张图进待发条后切到别的对话再回来：文字、提及 chip、待发条上的图都还在，另一个对话是空的'), async () => {
  const { space, emp, chat } = await spaceWithChat();
  const other = await api('POST', `/team/v1/spaces/${space.id}/chats`, { body: { employee_id: emp.id, title: accName('chat') } });
  await openChat(space, chat);
  await input().click();
  await page.keyboard.type('acc 草稿 @');
  const list = page.getByRole('listbox', { name: '提及' });
  await list.waitFor();
  await press(list.getByRole('option', { name: new RegExp(emp.name) }));
  await paste([png('acc-draft.png')]);
  await tray('acc-draft.png').waitFor();
  await openChat(space, other);
  assert.equal(await input().textContent(), '', '另一个对话的输入框带着这边的草稿');
  assert.equal(await tray('acc-draft.png').count(), 0, '另一个对话的待发条带着这边的图');
  await openChat(space, chat);
  await until(async () => (await input().textContent()).includes('acc 草稿'), '切回来草稿的文字没了');
  await input().locator('[data-mention="employee"]').waitFor();
  await tray('acc-draft.png').waitFor();
});

test(acc.case('D-2024', 'Team 对话「添加到当前对话」照 Solo：消息菜单把消息放成摘要链接插进输入框，选中回复文字点浮动按钮放成引用块；按钮叫「添加到当前对话」，发出去的消息带链接和引用'), async () => {
  const { space, chat } = await spaceWithChat();
  await openChat(space, chat);
  await input().click();
  await page.keyboard.type('只回复：acc 回执已收到');
  await page.keyboard.press('Enter');
  const asked = await until(async () => (await messagesOf(chat))[0], '第一条消息没发出');
  const reply = page.locator('[data-role="assistant"]').filter({ hasText: '回执已收到' }).first();
  await reply.waitFor({ timeout: 120_000 });

  // 消息菜单：放进输入框的是摘要链接，不是 beatrice:// 裸地址
  const mine = page.locator('[data-role="user"]').filter({ hasText: 'acc 回执已收到' }).first();
  await mine.hover();
  await press(mine.getByRole('button', { name: '更多消息操作', exact: true }));
  assert.equal(await page.getByRole('menuitem', { name: '添加到当前任务' }).count(), 0, 'Team 对话里菜单还叫「添加到当前任务」');
  await press(page.getByRole('menuitem', { name: '添加到当前对话', exact: true }));
  await until(async () => (await input().locator('a').filter({ hasText: 'acc 回执已收到' }).count()) === 1, '输入框里没有这条消息的摘要链接');
  assert.ok(!(await input().textContent()).includes('beatrice://'), '输入框里出现了 beatrice:// 裸地址');

  // 选中回复里的文字：浮动按钮叫「添加到当前对话」，点了放成引用块
  await reply.evaluate((el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode()) && !node.textContent.includes('回执已收到'));
    const start = node.textContent.indexOf('回执已收到');
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, start + '回执已收到'.length);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  const floating = page.getByRole('button', { name: '添加到当前对话', exact: true });
  await floating.waitFor();
  assert.equal(await page.getByRole('button', { name: '添加到当前任务' }).count(), 0, '浮动按钮还叫「添加到当前任务」');
  await press(floating);
  await input().locator('blockquote').filter({ hasText: '回执已收到' }).waitFor();

  await press(sendButton());
  const sent = await until(async () => (await messagesOf(chat)).find((m) => m.id !== asked.id), '带链接和引用的消息没发出');
  assert.match(sent.content, new RegExp(`\\[只回复：acc 回执已收到\\]\\(beatrice://team/${space.id}/chat/${chat.id}\\?message=[^)]+\\)`), `消息里没有摘要链接：${sent.content}`);
  assert.match(sent.content, /^> 回执已收到$/m, `消息里没有引用块：${sent.content}`);
});

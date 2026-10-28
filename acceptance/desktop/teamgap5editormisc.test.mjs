// Team · 体验对齐 Multica 第五轮 · 编辑器细节（桌面）：D-1620 ~ D-1626。
// D-1620 描述里列表 Tab 缩进 / Shift-Tab 退回；D-1621 第一项 Tab 不动也不把焦点带出编辑器；D-1622 待办项 Tab；D-1623 评论框列表 Tab；
// D-1624 编辑器里鼠标停在链接上出地址卡片；D-1625 描述里的图片悬停工具条（查看 / 下载 / 复制链接 / 复制图片 / 删除）；
// D-1626 评论里的图片悬停工具条没有删除。
// 「下载」会弹系统的「另存为」，驱动不了，只验按钮在、不点；粘贴用页面里构造的 ClipboardEvent（带 File）派发。
// 团队空间、任务、评论经控制面对外接口准备，收尾删团队空间。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, press, test, USER } from './desktop.mjs';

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

async function createSpace() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

const createIssue = (space, body) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });
const getIssue = (issue) => api('GET', `/team/v1/issues/${issue.id}`);

async function until(pred, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(250);
  }
  assert.fail(label);
}

async function openIssue(space, issue) {
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
}

const descEditor = () => page.getByRole('textbox', { name: '添加描述（支持 Markdown）…', exact: true });
const commentEditor = () => page.getByRole('textbox', { name: /^写评论…/ });

// 1×1 PNG
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const pasteImage = (locator, name) =>
  locator.evaluate(
    (el, { name, base64 }) => {
      const dt = new DataTransfer();
      dt.items.add(new File([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], name, { type: 'image/png' }));
      el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
    },
    { name, base64: PNG_BASE64 },
  );

async function uploadBlob(space, name, type, body) {
  const res = await fetch(`${CP_URL}/team/v1/spaces/${space.id}/blobs`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${me.token}`, 'X-Filename': name, 'Content-Type': type },
    body,
  });
  const json = await res.json();
  if (!res.ok || json.error) throw new Error(`上传 ${name} 失败: ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
  return json.result.id;
}

/** 点进第 n 项（从 0 起）末尾 */
async function cursorInItem(editor, n) {
  await editor.locator('li').nth(n).locator('p').first().click();
  await page.keyboard.press('End');
}

const savedDescription = (issue, pattern, label) => until(async () => pattern.test((await getIssue(issue)).description) && (await getIssue(issue)).description, label);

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

test(acc.case('D-1620', '描述里的列表：光标在第二项按 Tab → 缩进成第一项的子项，服务端描述变 `- acc 甲` 加两格缩进的 `- acc 乙`；再按 Shift+Tab → 回到同级'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '- acc 甲\n- acc 乙' });
  await openIssue(space, issue);
  await descEditor().waitFor();
  await cursorInItem(descEditor(), 1);
  await page.keyboard.press('Tab');
  await descEditor().locator('li li').waitFor();
  await savedDescription(issue, /- acc 甲\n {2}- acc 乙/, '缩进后服务端描述不是嵌套列表');
  await page.keyboard.press('Shift+Tab');
  await descEditor().locator('li li').waitFor({ state: 'detached' });
  await savedDescription(issue, /^- acc 甲\n- acc 乙$/, '退回后服务端描述不是同级两项');
});

test(acc.case('D-1621', '描述里的列表：光标在第一项按 Tab → 列表不变，键盘焦点仍在描述编辑器里（不跳到别的控件）；接着打字字落在这一项'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '- acc 甲\n- acc 乙' });
  await openIssue(space, issue);
  await descEditor().waitFor();
  await cursorInItem(descEditor(), 0);
  await page.keyboard.press('Tab');
  assert.equal(await descEditor().locator('li li').count(), 0, '第一项被缩进了');
  assert.equal(await descEditor().evaluate((el) => el === document.activeElement), true, 'Tab 把焦点带出了描述编辑器');
  await page.keyboard.type('X');
  await savedDescription(issue, /- acc 甲X\n- acc 乙/, '字没有落在第一项末尾');
});

test(acc.case('D-1622', '描述里的待办清单：光标在已勾的第二项按 Tab → 缩进成第一项的子待办，仍是已勾，服务端描述含 `- [ ] acc 一` 和两格缩进的 `- [x] acc 二`'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '- [ ] acc 一\n- [x] acc 二' });
  await openIssue(space, issue);
  await descEditor().waitFor();
  await cursorInItem(descEditor(), 1);
  await page.keyboard.press('Tab');
  await descEditor().locator('li li').waitFor();
  await savedDescription(issue, /- \[ \] acc 一\n {2}- \[x\] acc 二/, '缩进后的待办没有保持勾选');
});

test(acc.case('D-1623', '评论框里的列表：输入「- acc 甲」回车「acc 乙」，按 Tab → 第二项缩进，焦点仍在评论框；点「发送」→ 评论内容是 `- acc 甲` 加缩进的 `- acc 乙`'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  await openIssue(space, issue);
  await commentEditor().click();
  await page.keyboard.type('- acc 甲');
  await page.keyboard.press('Enter');
  await page.keyboard.type('acc 乙');
  await page.keyboard.press('Tab');
  await commentEditor().locator('li li').waitFor();
  assert.equal(await commentEditor().evaluate((el) => el === document.activeElement), true, 'Tab 把焦点带出了评论框');
  await press(page.getByRole('button', { name: '发送', exact: true }));
  const sent = await until(async () => (await api('GET', `/team/v1/issues/${issue.id}/comments`))[0], '评论没发出去');
  assert.match(sent.content, /- acc 甲\n {2}- acc 乙/, `评论内容不是嵌套列表：${sent.content}`);
});

test(acc.case('D-1624', '描述里有链接 `[acc 链接](https://example.com/acc)`，鼠标停在链接上 → 出地址卡片，写着 https://example.com/acc，带「复制链接」「在浏览器中打开」；鼠标移开后卡片消失'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '看 [acc 链接](https://example.com/acc) 这里' });
  await openIssue(space, issue);
  await descEditor().locator('a').hover();
  const card = page.getByRole('dialog', { name: '链接', exact: true });
  await card.waitFor();
  assert.ok((await card.textContent()).includes('https://example.com/acc'), '卡片里没有链接地址');
  await card.getByRole('button', { name: '复制链接', exact: true }).waitFor();
  await card.getByRole('button', { name: '在浏览器中打开', exact: true }).waitFor();
  await page.mouse.move(5, 5);
  await card.waitFor({ state: 'detached' });
});

test(acc.case('D-1625', '描述里粘贴一张图 `acc-shot.png` 后鼠标放到图上 → 出一排按钮：查看图片、下载、复制链接、复制图片、删除；点「查看图片」开应用内看图层，Esc 关；点「复制链接」提示「已复制链接」；点「删除」→ 图从描述里消失，服务端描述不再含 attachment://'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '看图' });
  await openIssue(space, issue);
  await descEditor().click();
  await page.keyboard.press('Control+End');
  await pasteImage(descEditor(), 'acc-shot.png');
  const img = descEditor().locator('img').first();
  await img.waitFor();
  await savedDescription(issue, /attachment:\/\//, '服务端描述里没有图片引用');
  await img.hover();
  const btn = (name) => descEditor().getByRole('button', { name, exact: true });
  for (const name of ['查看图片', '下载', '复制链接', '复制图片', '删除']) await btn(name).waitFor();
  await btn('查看图片').click();
  await page.locator('[data-team-preview]').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('[data-team-preview]').waitFor({ state: 'detached' });
  await img.hover();
  await btn('复制链接').click();
  await page.getByText('已复制链接', { exact: true }).first().waitFor();
  await img.hover();
  await btn('删除').click();
  await descEditor().locator('img').waitFor({ state: 'detached' });
  await until(async () => !(await getIssue(issue)).description.includes('attachment://'), '删除后服务端描述里还有图片引用');
});

test(acc.case('D-1626', '评论里的图片（正文 `![acc-pic.png](attachment://…)`）鼠标放上去 → 有查看图片、下载、复制链接、复制图片，没有「删除」'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  const blob = await uploadBlob(space, 'acc-pic.png', 'image/png', Buffer.from(PNG_BASE64, 'base64'));
  await api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content: `acc 看图\n\n![acc-pic.png](attachment://${blob})`, attachment_ids: [blob] } });
  await openIssue(space, issue);
  const img = page.locator('[data-description-image]').first();
  await img.waitFor();
  await img.hover();
  const bar = page.locator('[data-image-toolbar]').first();
  for (const name of ['查看图片', '下载', '复制链接', '复制图片']) await bar.getByRole('button', { name, exact: true }).waitFor();
  assert.equal(await bar.getByRole('button', { name: '删除', exact: true }).count(), 0, '评论里的图片不该有删除');
});

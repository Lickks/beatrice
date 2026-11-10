// Team · 体验对齐 Multica 第六轮 · 评论回复框常驻（桌面）：回复框先画静态壳（外观一样、没有「发送」按钮），点进去才挂编辑器、光标直接落进去。
// D-1640 点一下壳就能打字发送、连续回复；D-1641 点回复框外壳光标进回复框、评论头部没有「回复」图标、未发的回复刷新还在；D-1642 已删除的首条下没有回复框；
// D-1643 收件箱里的任务详情同样如此；D-1644 在壳上敲的第一个字不丢；D-1645 壳里的回形针点一下直接弹出选文件；D-1646 空回复框只有一行高。
// 团队空间、任务、评论经控制面 /team/v1 对外接口准备，收尾删团队空间。
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, test, USER } from './desktop.mjs';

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

const createIssue = (space, body = {}) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });
const postComment = (issue, content, parent_id, token) => api('POST', `/team/v1/issues/${issue.id}/comments`, { token, body: { content, parent_id } });
const getComments = (issue) => api('GET', `/team/v1/issues/${issue.id}/comments`);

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

async function openIssue(space, issue) {
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
}

const thread = (root) => page.locator(`[data-thread="${root.id}"]`);
const replyBox = (root) => thread(root).getByRole('textbox', { name: '回复…' });
const replyShell = (root) => thread(root).getByRole('button', { name: '回复…', exact: true });
const sendButtons = (root) => thread(root).getByRole('button', { name: '发送', exact: true });
const focused = (box) => box.evaluate((el) => el === document.activeElement);

before(async () => {
  ({ page } = await app());
  me = await login(USER, PASSWORD);
});
after(async () => {
  const errors = [];
  for (const fn of cleanups.reverse()) {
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

test(acc.case('D-1640', '任务里有一条评论：不点任何东西，这条讨论底部是占位「回复…」的输入框外观，此时讨论里没有「发送」按钮；点一下这个框 → 光标直接落进去，不用再点就能打字；发送 → 回复缩进在同一条讨论里，输入框仍在且已清空，能接着再回一条'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  const root = await postComment(issue, '/note acc-讨论首条');
  await openIssue(space, issue);

  await seen(replyShell(root), '讨论底部没有回复框');
  assert.equal(await sendButtons(root).count(), 0, '没碰回复框就已经有「发送」按钮');
  await press(replyShell(root));
  await seen(replyBox(root), '点一下回复框没变成可输入');
  await until(() => focused(replyBox(root)), '点进去后光标没落进回复框');
  await page.keyboard.type('/note acc-回复一');
  await press(sendButtons(root));
  await seen(thread(root).getByText('acc-回复一', { exact: true }), '回复没显示在讨论里');
  assert.equal(((await replyBox(root).innerText()) || '').trim(), '', '发送后回复框没清空');
  await replyBox(root).fill('/note acc-回复二');
  await press(sendButtons(root));
  await seen(thread(root).getByText('acc-回复二', { exact: true }), '第二条回复没显示');
  const replies = (await getComments(issue)).filter((c) => c.parent_id === root.id).map((c) => c.content);
  assert.deepEqual(replies.sort(), ['/note acc-回复一', '/note acc-回复二'], `服务端回复不对：${replies}`);
});

test(acc.case('D-1641', '点这条讨论的回复框外壳 → 光标直接落进回复框，不用再点一次就能打字；打了不发，刷新页面 → 回复框里还是那句话。评论卡片头部不再有「回复」图标'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  const root = await postComment(issue, '/note acc-讨论首条');
  await openIssue(space, issue);

  assert.equal(await page.locator(`[data-comment-id="${root.id}"]`).getByRole('button', { name: '回复', exact: true }).count(), 0, '评论头部不该再有「回复」图标');
  await press(replyShell(root));
  await until(async () => replyBox(root).evaluate((el) => el === document.activeElement), '点回复框外壳后光标没进回复框');
  await page.keyboard.type('acc-没发的回复');
  await until(async () => (await replyBox(root).innerText()).includes('acc-没发的回复'), '键盘输入没进回复框');

  await page.reload();
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
  await until(async () => (await replyBox(root).innerText().catch(() => '')).includes('acc-没发的回复'), '刷新后未发的回复没了');
  assert.equal((await getComments(issue)).filter((c) => c.parent_id === root.id).length, 0, '没点发送却发出去了');
});

test(acc.case('D-1642', '有回复的首条评论被删（留「评论已删除」占位）→ 这条讨论底部没有回复框；另一条正常讨论照有'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  const gone = await postComment(issue, '/note acc-被删的首条');
  await postComment(issue, '/note acc-留下的回复', gone.id);
  const live = await postComment(issue, '/note acc-正常的首条');
  await api('DELETE', `/team/v1/comments/${gone.id}`);
  await openIssue(space, issue);

  await page.locator(`[data-comment-id="${gone.id}"][data-deleted]`).waitFor();
  await seen(replyShell(live), '正常讨论没有回复框');
  assert.equal(await replyShell(gone).count(), 0, '已删除的首条下还有回复框');
  assert.equal(await replyBox(gone).count(), 0, '已删除的首条下还有回复框');
});

test(acc.case('D-1643', '收件箱里选中一条有评论通知的任务 → 右侧任务详情里每条讨论底部同样是回复框外观（没有「发送」按钮），点一下就能打字发送，回复归在同一条讨论'), async () => {
  const username = accName('tmp').replace(/-/g, '_');
  const created = await admin('admin_operator_create', { username, display_name: username, node_id: 'node_a' });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: username });
  });
  const other = await login(username, String(created.initial_password));
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token: other.token, body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`, { token: other.token }));
  await api('POST', `/team/v1/spaces/${space.id}/members`, { token: other.token, body: { user_id: me.userId, role: 'member' } });
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    token: other.token,
    body: { title: accName('inbox-issue'), assignee_type: 'member', assignee_id: me.userId },
  });
  const root = await postComment(issue, '/note acc-收件箱里的首条', undefined, other.token);

  await go(page, `#/team/${space.id}/inbox?issue=${issue.id}`);
  await seen(replyShell(root), '收件箱详情里讨论底部没有回复框');
  assert.equal(await sendButtons(root).count(), 0, '没碰回复框就已经有「发送」按钮');
  await press(replyShell(root));
  await seen(replyBox(root), '点一下回复框没变成可输入');
  await replyBox(root).fill('/note acc-收件箱里回复');
  await press(sendButtons(root));
  const reply = await until(async () => (await getComments(issue)).find((c) => c.content.includes('acc-收件箱里回复')), '回复没发出去');
  assert.equal(reply.parent_id, root.id, '回复没有归到同一条讨论');
});

test(acc.case('D-1644', '用键盘聚焦到讨论底部的回复框外壳后，第一下按键打的字不丢：连敲 abc → 回复框里是 abc，光标仍在里面'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  const root = await postComment(issue, '/note acc-讨论首条');
  await openIssue(space, issue);

  await replyShell(root).focus();
  await page.keyboard.type('abc');
  await seen(replyBox(root), '敲字后回复框没挂出来');
  await until(async () => ((await replyBox(root).innerText()) || '').trim() === 'abc', `首字丢了，回复框里是：${await replyBox(root).innerText().catch(() => '')}`);
  await until(() => focused(replyBox(root)), '敲字后光标不在回复框里');
});

test(acc.case('D-1645', '讨论底部的回复框外壳上点回形针 → 不用先点回复框，直接弹出选文件；选一个文件 → 回复框挂出来、文件进回复框的附件小条（不进正文），发送 → 回复带着这个普通附件、正文里没有它的链接'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  const root = await postComment(issue, '/note acc-讨论首条');
  await openIssue(space, issue);

  const dir = await mkdtemp(path.join(tmpdir(), 'acc-reply-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'acc-reply.txt');
  await writeFile(file, 'acc reply attachment');

  await seen(replyShell(root), '讨论底部没有回复框');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: 10_000 }), thread(root).getByRole('button', { name: '添加附件', exact: true }).click()]);
  assert.equal(await replyBox(root).count(), 0, '选文件之前就把回复框挂出来了');
  await chooser.setFiles(file);
  await seen(replyBox(root), '选完文件回复框没挂出来');
  await seen(thread(root).locator('[data-attachment-chip="acc-reply.txt"]').getByRole('button', { name: 'acc-reply.txt', exact: true }), '选的文件没进回复框的附件小条');
  assert.equal(await replyBox(root).locator('[data-file-card]').count(), 0, '选的文件不该嵌进回复正文');
  await replyBox(root).click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('acc-带附件的回复');
  await press(sendButtons(root));
  const reply = await until(async () => (await getComments(issue)).find((c) => c.parent_id === root.id), '回复没发出去');
  assert.equal(reply.attachments?.length, 1, `回复没带上附件：${JSON.stringify(reply.attachments)}`);
  assert.equal(reply.attachments[0].filename, 'acc-reply.txt');
  assert.notEqual(reply.attachments[0].embedded, true, '回形针选的文件该是普通附件');
  assert.doesNotMatch(reply.content, /attachment:\/\//, '回复正文里不该有文件链接');
});

test(acc.case('D-1646', '讨论底部的回复框空着时只有一行高（不超过 48px），占位「回复…」、回形针在同一行；点进去挂上编辑器后，空框高度和点之前一样（差不超过 4px）；按 Shift+Enter 打出三行字 → 框随内容长高'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  const root = await postComment(issue, '/note acc-讨论首条');
  await openIssue(space, issue);

  const shell = thread(root).locator('[data-reply-shell]');
  await seen(shell, '讨论底部没有回复框');
  const before = await shell.boundingBox();
  assert.ok(before.height <= 48, `空回复框太高：${before.height}px`);
  const clip = await thread(root).getByRole('button', { name: '添加附件' }).boundingBox();
  const hint = await replyShell(root).boundingBox();
  assert.ok(clip.y < hint.y + hint.height && hint.y < clip.y + clip.height, '回形针和占位字不在同一行');

  await press(replyShell(root));
  await until(() => focused(replyBox(root)), '点进去后光标没落进回复框');
  const box = thread(root).locator('[data-comment-draft]');
  const woken = await box.boundingBox();
  assert.ok(Math.abs(woken.height - before.height) <= 4, `挂上编辑器后高度变了：${before.height}px → ${woken.height}px`);

  await page.keyboard.type('acc-第一行');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('acc-第二行');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('acc-第三行');
  const grown = await until(async () => {
    const b = await box.boundingBox();
    return b.height > woken.height + 30 ? b : null;
  }, '打了三行字回复框没长高');
  assert.ok(grown.height > woken.height);
});

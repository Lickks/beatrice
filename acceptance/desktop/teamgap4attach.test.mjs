// Team · 附件与图片原位显示（体验对齐 Multica 第四轮 · 桌面）：D-1440 评论里的图片显示缩略图、点开大图；D-1441 评论框粘贴的图、新建任务弹窗里拖进来的图都嵌在正文里（不进待发 / 待提交附件条）；
// D-1445 JSON 可折叠树。
// D-1446 对话消息里的图片和文件原位铺开；D-1447 对话输入框里待发的图片显示缩略图。
// 「下载」会弹系统的「另存为」对话框，驱动不了，只验按钮在、不点。
// 缩略图是 background-image 的按钮（data-thumb），看大图时页面里才有 img[src^="blob:"]。
// 团队空间、任务、评论、附件、数字员工经控制面对外接口准备，收尾删空间（和数字员工的 AI 账号）。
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

async function createSpace() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

const createIssue = (space, body) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });

// 1×1 PNG
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const PNG = Buffer.from(PNG_B64, 'base64');

async function uploadBlob(space, name, type = 'text/plain', body = Buffer.from(name)) {
  const res = await fetch(`${CP_URL}/team/v1/spaces/${space.id}/blobs`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${me.token}`, 'X-Filename': name, 'Content-Type': type },
    body,
  });
  const json = await res.json();
  if (!res.ok || json.error) throw new Error(`上传 ${name} 失败: ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
  return json.result.id;
}

/** 在 locator 上派发带一张真 PNG 的 paste / drop（缩略图要解得出来，纯文本冒充的图不行） */
function dispatchPng(locator, kind, name) {
  return locator.evaluate(
    (el, { kind, name, b64 }) => {
      const dt = new DataTransfer();
      dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], name, { type: 'image/png' }));
      const init = { bubbles: true, cancelable: true };
      el.dispatchEvent(kind === 'paste' ? new ClipboardEvent('paste', { ...init, clipboardData: dt }) : new DragEvent(kind, { ...init, dataTransfer: dt }));
    },
    { kind, name, b64: PNG_B64 },
  );
}

async function openIssue(space, issue) {
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
}

const commentBox = () => page.getByRole('textbox', { name: /^写评论/ });
/** 回形针右边附件小条上的一个附件 */
const draftChip = (name) => page.locator(`[data-attachment-chip="${name}"]`);
const card = (name) => page.locator('[data-attachment-id]').filter({ hasText: name });
const preview = () => page.locator('[data-team-preview]');
const bigImage = () => page.locator('img[src^="blob:"]');
const position = () => page.locator('[data-preview-position]');
const thumbReady = (scope) => scope.locator('[data-thumb="ready"]');

async function commentWith(space, issue, files) {
  const ids = [];
  for (const f of files) ids.push(await uploadBlob(space, f.name, f.type, f.body ?? Buffer.from(f.name)));
  await api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content: 'acc 附件', attachment_ids: ids } });
}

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
  const chat = await api('POST', `/team/v1/spaces/${space.id}/chats`, { body: { employee_id: emp.id, title: accName('chat') } });
  return { space, emp, chat };
}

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

test(acc.case('D-1440', '评论里的图片附件：直接显示缩略图（不用点开），点缩略图看大图，Esc 关；非图片仍是文件卡片'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  await commentWith(space, issue, [
    { name: 'acc-pic.png', type: 'image/png', body: PNG },
    { name: 'acc-note.txt', type: 'text/plain' },
  ]);
  await openIssue(space, issue);

  const pic = card('acc-pic.png');
  await thumbReady(pic).waitFor();
  assert.equal(await bigImage().count(), 0, '没点开就出现了大图');
  assert.equal(await card('acc-note.txt').locator('[data-thumb]').count(), 0, 'txt 附件不该有缩略图');

  await press(pic.getByRole('button', { name: 'acc-pic.png', exact: true }));
  await bigImage().waitFor();
  await page.keyboard.press('Escape');
  await bigImage().waitFor({ state: 'detached' });
});

test(acc.case('D-1441', '图片的显示：评论框粘贴一张图，图嵌在评论正文里（不进附件小条）；新建任务弹窗里把一张图拖进描述，图嵌在描述里、不进附件小条'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  await openIssue(space, issue);

  await dispatchPng(commentBox(), 'paste', 'acc-draft.png');
  await commentBox().locator('img').first().waitFor();
  assert.equal(await draftChip('acc-draft.png').count(), 0, '粘贴的图不该进附件小条');

  await go(page, `#/team/${space.id}/issues`);
  await press(page.getByRole('main').getByRole('button', { name: '新建任务', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建任务' });
  await dialog.getByLabel('标题', { exact: true }).fill(accName('issue'));
  const desc = dialog.getByRole('textbox', { name: '添加描述（支持 Markdown）…', exact: true });
  await dispatchPng(desc, 'drop', 'acc-new.png');
  await desc.locator('img').first().waitFor();
  assert.equal(await draftChip('acc-new.png').count(), 0, '拖进描述的图不该进附件小条，应该嵌在描述里');
});

test(acc.case('D-1445', 'JSON 附件：预览是可折叠的树（对象根展开一层，深一层默认折叠并在行尾预览），点节点展开 / 折叠；「原文」切回文本；不是合法 JSON 时按原文显示并提示'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  await commentWith(space, issue, [
    { name: 'acc-tree.json', type: 'application/json', body: Buffer.from(JSON.stringify({ acc: { top: 11, deep: { leaf: 4242 } }, name: 'acc-n' })) },
    { name: 'acc-bad.json', type: 'application/json', body: Buffer.from('{ acc-坏的') },
  ]);
  await openIssue(space, issue);
  await press(card('acc-tree.json').getByRole('button', { name: /acc-tree\.json/ }).first());

  const tree = preview().locator('[data-preview-tree]');
  await tree.waitFor();
  await tree.getByText('11', { exact: true }).waitFor();
  assert.equal(await tree.getByText('4242', { exact: true }).count(), 0, '深一层没有默认折叠');
  const deep = tree.getByRole('button', { name: /^deep/ });
  assert.equal(await deep.getAttribute('aria-expanded'), 'false');
  await press(deep);
  await tree.getByText('4242', { exact: true }).waitFor();
  await press(deep);
  await tree.getByText('4242', { exact: true }).waitFor({ state: 'detached' });

  await press(preview().getByRole('button', { name: '原文', exact: true }));
  await preview().locator('[data-preview-text]').getByText('"leaf":4242').waitFor();
  await page.keyboard.press('Escape');
  await preview().waitFor({ state: 'detached' });

  await press(card('acc-bad.json').getByRole('button', { name: /acc-bad\.json/ }).first());
  await preview().locator('[data-preview-text]').getByText('无法解析这个文件，已按原文显示。').waitFor();
  await preview().locator('[data-preview-text]').getByText('acc-坏的').waitFor();
});

test(acc.case('D-1446', '对话消息里的附件原位铺开：发出的消息带一张图和一个 txt → 图直接显示缩略图、txt 是文件卡片，点图看大图，预览里能翻到 txt'), async () => {
  const { space, chat } = await spaceWithChat();
  const ids = [await uploadBlob(space, 'acc-chat.png', 'image/png', PNG), await uploadBlob(space, 'acc-chat.txt', 'text/plain', Buffer.from('acc-对话文本'))];
  const sent = await api('POST', `/team/v1/chats/${chat.id}/messages`, { body: { locale: 'zh-CN', content: 'acc 看附件', attachment_ids: ids } });
  cleanups.unshift(() => api('POST', `/team/v1/runs/${sent.run_id}/cancel`).catch(() => {}));
  await go(page, `#/team/${space.id}/chat?session=${chat.id}`);

  const message = page.locator('[data-role="user"]').filter({ hasText: 'acc 看附件' });
  await message.waitFor();
  await thumbReady(message.locator('[data-attachment-id]').filter({ hasText: 'acc-chat.png' })).waitFor();
  assert.equal(await bigImage().count(), 0, '没点开就出现了大图');
  const txt = message.locator('[data-attachment-id]').filter({ hasText: 'acc-chat.txt' });
  await txt.waitFor();
  assert.equal(await txt.locator('[data-thumb]').count(), 0, 'txt 附件不该有缩略图');

  await press(message.getByRole('button', { name: 'acc-chat.png', exact: true }));
  await bigImage().waitFor();
  assert.equal((await position().innerText()).replace(/\s/g, ''), '1/2');
  await press(page.getByRole('button', { name: '下一个', exact: true }));
  await preview().locator('[data-preview-text]').getByText('acc-对话文本').waitFor();
  assert.equal((await position().innerText()).replace(/\s/g, ''), '2/2');
});

test(acc.case('D-1447', '对话输入框：粘贴一张图 → 待发条上是缩略图（不是文件名胶囊），点它看大图，点「移除」后消失；文本文件仍是文件名胶囊'), async () => {
  const { space, chat } = await spaceWithChat();
  await go(page, `#/team/${space.id}/chat?session=${chat.id}`);
  const input = page.getByRole('textbox', { name: '消息', exact: true });
  await input.waitFor();
  const composerBar = page.locator('[data-chat-composer]');

  await dispatchPng(input, 'paste', 'acc-in.png');
  const thumb = composerBar.locator('[data-chat-attachment-thumb="acc-in.png"]');
  await thumb.waitFor();
  await thumbReady(thumb).waitFor();
  await press(thumb.getByRole('button', { name: 'acc-in.png', exact: true }));
  await bigImage().waitFor();
  await page.keyboard.press('Escape');
  await bigImage().waitFor({ state: 'detached' });

  await input.evaluate((el) => {
    const dt = new DataTransfer();
    dt.items.add(new File(['acc'], 'acc-in.txt', { type: 'text/plain' }));
    el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
  });
  await composerBar.getByRole('button', { name: '移除 acc-in.txt', exact: true }).waitFor();
  assert.equal(await composerBar.locator('[data-chat-attachment-thumb="acc-in.txt"]').count(), 0, 'txt 不该是缩略图');

  await press(composerBar.getByRole('button', { name: '移除 acc-in.png', exact: true }));
  await thumb.waitFor({ state: 'detached' });
});

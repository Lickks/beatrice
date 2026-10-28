// Team · 附件与图片原位显示（体验对齐 Multica 第四轮 · 桌面）：D-1440 评论里的图片显示缩略图、点开大图；D-1441 评论框粘贴的图嵌在正文里、新建任务弹窗里待提交的图显示缩略图；
// D-1442 附件卡片和预览里有「下载」；D-1443 预览里上一个 / 下一个（到头禁用、方向键）；D-1444 CSV 表格；D-1445 JSON 可折叠树；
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
const draftChip = (name) => page.locator(`[data-draft-attachment="${name}"]`);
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

test(acc.case('D-1441', '图片的显示：评论框粘贴一张图，图嵌在评论正文里（不进待发条）；新建任务弹窗拖进一张图，待提交附件条上是缩略图，点它看大图，移除后消失'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  await openIssue(space, issue);

  await dispatchPng(commentBox(), 'paste', 'acc-draft.png');
  await commentBox().locator('img').first().waitFor();
  assert.equal(await draftChip('acc-draft.png').count(), 0, '粘贴的图不该进待发附件条');

  await go(page, `#/team/${space.id}/issues`);
  await press(page.getByRole('main').getByRole('button', { name: '新建任务', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建任务' });
  await dialog.getByLabel('标题', { exact: true }).fill(accName('issue'));
  await dispatchPng(dialog, 'drop', 'acc-new.png');
  await draftChip('acc-new.png').waitFor();
  await thumbReady(draftChip('acc-new.png')).waitFor();
  await press(draftChip('acc-new.png').getByRole('button', { name: 'acc-new.png', exact: true }));
  await bigImage().waitFor();
  await page.keyboard.press('Escape');
  await bigImage().waitFor({ state: 'detached' });
  await press(draftChip('acc-new.png').getByRole('button', { name: '删除', exact: true }));
  await draftChip('acc-new.png').waitFor({ state: 'detached' });
});

test(acc.case('D-1442', '附件下载：评论里的附件卡片和附件预览的右上角都有「下载」按钮（点了弹系统另存为，这里不点）'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  await commentWith(space, issue, [
    { name: 'acc-note.txt', type: 'text/plain', body: Buffer.from('acc-文本内容') },
    { name: 'acc-pic.png', type: 'image/png', body: PNG },
    { name: 'acc-data.bin', type: 'application/octet-stream', body: Buffer.from([0, 1, 2, 3]) },
  ]);
  await openIssue(space, issue);

  for (const name of ['acc-note.txt', 'acc-pic.png', 'acc-data.bin']) {
    await card(name).hover();
    await card(name).getByRole('button', { name: '下载', exact: true }).waitFor();
  }
  await press(card('acc-note.txt').getByRole('button', { name: 'acc-note.txt', exact: true }));
  await preview().locator('[data-preview-text]').getByText('acc-文本内容').waitFor();
  await preview().getByRole('button', { name: '下载', exact: true }).waitFor();
});

test(acc.case('D-1443', '附件预览翻页：评论带 txt、png、txt、bin 四个附件，从第一个点开 → 「1 / 3」，上一个不可点；下一个到图片、再到第二个 txt（不可预览的 bin 不在里面），到头下一个不可点；方向键和按钮一样翻页'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  await commentWith(space, issue, [
    { name: 'acc-a.txt', type: 'text/plain', body: Buffer.from('acc-第一个') },
    { name: 'acc-b.png', type: 'image/png', body: PNG },
    { name: 'acc-c.txt', type: 'text/plain', body: Buffer.from('acc-第三个') },
    { name: 'acc-d.bin', type: 'application/octet-stream', body: Buffer.from([0, 1, 2, 3]) },
  ]);
  await openIssue(space, issue);
  const prev = () => page.getByRole('button', { name: '上一个', exact: true });
  const next = () => page.getByRole('button', { name: '下一个', exact: true });

  await press(card('acc-a.txt').getByRole('button', { name: 'acc-a.txt', exact: true }));
  await preview().locator('[data-preview-text]').getByText('acc-第一个').waitFor();
  assert.equal((await position().innerText()).replace(/\s/g, ''), '1/3');
  assert.ok(await prev().isDisabled(), '第一个的「上一个」没禁用');

  await press(next());
  await bigImage().waitFor();
  assert.equal((await position().innerText()).replace(/\s/g, ''), '2/3');

  await press(next());
  await preview().locator('[data-preview-text]').getByText('acc-第三个').waitFor();
  assert.equal((await position().innerText()).replace(/\s/g, ''), '3/3');
  assert.ok(await next().isDisabled(), '最后一个的「下一个」没禁用');

  await page.keyboard.press('ArrowLeft');
  await bigImage().waitFor();
  await page.keyboard.press('ArrowLeft');
  await preview().locator('[data-preview-text]').getByText('acc-第一个').waitFor();
  await page.keyboard.press('Escape');
  await preview().waitFor({ state: 'detached' });
});

test(acc.case('D-1444', 'CSV 附件：预览是表格（带行号、行数列数），点表头按数字升序、再点降序、第三次回文件顺序（空单元格始终排最后）；「原文」切回文本'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  await commentWith(space, issue, [{ name: 'acc-score.csv', type: 'text/csv', body: Buffer.from('name,score\nacc-b,2\nacc-a,10\nacc-c,\nacc-d,5\n') }]);
  await openIssue(space, issue);
  await press(card('acc-score.csv').getByRole('button', { name: /acc-score\.csv/ }).first());

  const table = preview().locator('[data-preview-table]');
  await table.waitFor();
  const names = async () => (await table.locator('tbody tr td:nth-child(2)').allInnerTexts()).map((s) => s.trim());
  assert.deepEqual(await names(), ['acc-b', 'acc-a', 'acc-c', 'acc-d'], '文件顺序不对');
  await table.getByText('4 行').waitFor();
  await table.getByText('2 列').waitFor();

  const header = table.getByRole('button', { name: 'score', exact: true });
  await press(header);
  assert.deepEqual(await names(), ['acc-b', 'acc-d', 'acc-a', 'acc-c'], '升序应按数字 2、5、10，空的最后');
  await press(header);
  assert.deepEqual(await names(), ['acc-a', 'acc-d', 'acc-b', 'acc-c'], '降序应 10、5、2，空的最后');
  await press(header);
  assert.deepEqual(await names(), ['acc-b', 'acc-a', 'acc-c', 'acc-d'], '第三次没回到文件顺序');

  await press(preview().getByRole('button', { name: '原文', exact: true }));
  await preview().locator('[data-preview-text]').getByText('name,score').waitFor();
  assert.equal(await table.count(), 0, '切到原文后表格还在');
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
  const sent = await api('POST', `/team/v1/chats/${chat.id}/messages`, { body: { content: 'acc 看附件', attachment_ids: ids } });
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

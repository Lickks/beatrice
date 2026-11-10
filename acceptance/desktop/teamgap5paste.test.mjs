// D-1563 有文件还在上传时评论发不出去；D-1564 评论框里粘贴的非图片文件进附件小条；D-1565 描述里粘贴的图从正文删掉后不会冒到附件列表里；D-1566 评论里嵌的图同理。D-1567 不写（见用例清单）。
// 粘贴 / 拖放用页面里构造的 ClipboardEvent / DragEvent（带 DataTransfer 里的 File / 文本）派发，和系统剪贴板、真拖动走同一段处理。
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
const commentsOf = (issue) => api('GET', `/team/v1/issues/${issue.id}/comments`);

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
const commentBox = () => page.getByRole('textbox', { name: /^写评论/ });
/** 回形针右边附件小条上的一个附件 */
const draftChip = (name) => page.locator(`[data-attachment-chip="${name}"]`);
/** 下方附件卡片行里这个文件的卡片（正文里的图片、文件卡片不带 data-attachment-id） */
const listed = (name) => page.locator('[data-attachment-id]').filter({ hasText: name });
const sendButton = () => page.getByRole('button', { name: '发送', exact: true });
const placeholder = () => page.locator('[data-upload-placeholder]');

// 1×1 PNG
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** 往 locator 派发 paste / drop：files 是 [{ name, type, base64? , text?, size? }]，data 是 { 'text/plain': …, 'text/html': … } */
function dispatch(locator, kind, { files = [], data = {} } = {}) {
  return locator.evaluate(
    (el, { kind, files, data }) => {
      const dt = new DataTransfer();
      for (const f of files) {
        const body = f.base64 ? Uint8Array.from(atob(f.base64), (c) => c.charCodeAt(0)) : f.size ? new Uint8Array(f.size) : f.text ?? f.name;
        dt.items.add(new File([body], f.name, { type: f.type }));
      }
      for (const [type, value] of Object.entries(data)) dt.setData(type, value);
      const init = { bubbles: true, cancelable: true };
      el.dispatchEvent(kind === 'paste' ? new ClipboardEvent('paste', { ...init, clipboardData: dt }) : new DragEvent(kind, { ...init, dataTransfer: dt }));
    },
    { kind, files, data },
  );
}
const png = (name) => ({ name, type: 'image/png', base64: PNG_BASE64 });
const txt = (name) => ({ name, type: 'text/plain', text: name });

/** 点进描述，光标放到末尾 */
async function focusDescription() {
  await descEditor().waitFor();
  await descEditor().click();
  await page.keyboard.press('Control+End');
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

test(acc.case('D-1563', '评论框附件小条里有文件还在上传：发送被挡住并写明原因，传完才能发送，评论带着这个文件'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  await openIssue(space, issue);
  await commentBox().click();
  await page.keyboard.type('acc 带大文件');
  // 48 MB 的文件，上传要几秒，足够看到附件小条上转圈期间的发送状态
  await dispatch(commentBox(), 'paste', { files: [{ name: 'acc-big.bin', type: 'application/octet-stream', size: 48 * 1024 * 1024 }] });
  await draftChip('acc-big.bin').first().waitFor({ timeout: 5_000 });
  assert.equal(await sendButton().isDisabled(), true, '上传中发送按钮还能点');
  await page.getByText('有文件还没传完，传完（或移除传失败的）才能发送', { exact: false }).first().waitFor();

  // 传完：小条上的文件名变成能点开预览的按钮
  await draftChip('acc-big.bin').getByRole('button', { name: 'acc-big.bin', exact: true }).waitFor({ timeout: 120_000 });
  assert.equal(await commentBox().locator('[data-file-card]').count(), 0, '文件不该嵌进评论正文');
  await until(async () => !(await sendButton().isDisabled()), '传完后发送按钮仍不可点');
  await press(sendButton());
  const sent = await until(async () => (await commentsOf(issue)).find((c) => c.content.includes('acc 带大文件')), '评论没发出去', 20_000);
  assert.deepEqual(sent.attachments.map((a) => a.filename), ['acc-big.bin'], '评论没带上这个文件');
});

test(acc.case('D-1564', '评论框里粘贴文件：非图片进回形针右边的附件小条，不进评论正文；发送后评论带着这个附件，正文里没有它的链接，评论下面的附件区显示一份'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  await openIssue(space, issue);
  await commentBox().click();
  await page.keyboard.type('acc 看文件');
  await dispatch(commentBox(), 'paste', { files: [txt('acc-paste.txt')] });
  await draftChip('acc-paste.txt').waitFor();
  assert.equal(await commentBox().locator('[data-file-card]').count(), 0, '粘贴的非图片文件不该嵌进评论正文');
  await until(async () => !(await sendButton().isDisabled()), '附件传完后发送按钮还不能点');
  await press(sendButton());
  const sent = await until(async () => (await commentsOf(issue)).find((c) => c.content.includes('acc 看文件')), '评论没发出去');
  assert.doesNotMatch(sent.content, /attachment:\/\//, '评论正文里不该有附件链接');
  assert.deepEqual(sent.attachments.map((a) => a.filename), ['acc-paste.txt']);
  const entry = page.locator(`[data-comment-id="${sent.id}"]`);
  await entry.locator('[data-attachment-id]').filter({ hasText: 'acc-paste.txt' }).waitFor();
  assert.equal(await entry.locator('[data-attachment-id]').count(), 1, '评论下面的附件区该正好显示一份');
});

test(acc.case('D-1565', '描述里粘贴图片后把图从正文删掉：下面的附件列表里不会冒出它；撤销图回来，列表仍没有；回形针选的文件挂成下面列表里的附件、不进正文；非嵌入的附件（建任务时直接挂的）照常列出；附件记录和文件没有被真删'), async () => {
  const space = await createSpace();
  // 非嵌入的附件（员工用工具传的 / 旧数据）：建任务时直接挂上
  const up = await fetch(`${CP_URL}/team/v1/spaces/${space.id}/blobs`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${me.token}`, 'X-Filename': 'acc-plain.txt', 'Content-Type': 'text/plain' },
    body: Buffer.from('acc-plain'),
  });
  const plain = (await up.json()).result;
  const issue = await createIssue(space, { description: '看图', attachment_ids: [plain.id] });
  await openIssue(space, issue);
  await listed('acc-plain.txt').waitFor();
  await focusDescription();
  await dispatch(descEditor(), 'paste', { files: [png('acc-gone.png')] });
  await descEditor().locator('img').first().waitFor();
  const withImg = await until(async () => {
    const got = await getIssue(issue);
    return /attachment:\/\/[^)]+/.test(got.description) && got;
  }, '服务端描述里没有图片引用', 8_000);
  const att = withImg.attachments.find((a) => a.filename === 'acc-gone.png');
  assert.ok(att, '图片没有挂成任务附件');
  assert.equal(att.embedded, true, '正文里粘贴的图没有标成嵌入');
  assert.equal(await listed('acc-gone.png').count(), 0, '正文里有图，下面的附件列表里又列了一遍');

  // 用回形针再加一个文件：直接挂成任务附件，列在下面，不进正文
  await page.locator('[data-issue-reactions] input[type="file"]').setInputFiles({ name: 'acc-clip.txt', mimeType: 'text/plain', buffer: Buffer.from('acc-clip') });
  await listed('acc-clip.txt').waitFor();
  assert.equal(await descEditor().locator('[data-file-card]').count(), 0, '回形针选的文件该列在下面的附件列表里，不该嵌进正文');

  // 删掉正文里的图：附件列表里不出现它
  await descEditor().locator('img').first().click();
  await page.keyboard.press('Backspace');
  await descEditor().locator('img').waitFor({ state: 'detached' });
  await until(async () => !/attachment:\/\//.test((await getIssue(issue)).description), '服务端描述里还留着图片引用', 8_000);
  await page.waitForTimeout(500);
  assert.equal(await listed('acc-gone.png').count(), 0, '图从正文删掉后冒到了附件列表里');
  await listed('acc-plain.txt').waitFor();
  // 附件记录和文件还在（没有真删）
  const afterDel = await getIssue(issue);
  assert.ok(afterDel.attachments.some((a) => a.filename === 'acc-gone.png' && a.embedded), '删图把附件记录删掉了');
  const blob = await fetch(`${CP_URL}/team/v1/blobs/${att.blob_id}`, { headers: { Authorization: `Bearer ${me.token}` } });
  assert.equal(blob.status, 200, '删图把文件删掉了');

  // 撤销：图回来，列表仍没有
  await descEditor().click();
  await page.keyboard.press('Control+z');
  await descEditor().locator('img').first().waitFor();
  await until(async () => new RegExp(`attachment://${att.blob_id}`).test((await getIssue(issue)).description), '撤销后服务端描述里没有图片引用', 8_000);
  assert.equal(await listed('acc-gone.png').count(), 0, '撤销后图在附件列表里又冒出来了');
  // 刷新后图还能显示（撤销回来的不是坏图）
  await page.reload();
  await descEditor().locator('img').first().waitFor();
  assert.equal(await listed('acc-gone.png').count(), 0, '刷新后图在附件列表里冒出来了');
});

test(acc.case('D-1566', '评论里粘贴的图同理：评论下面的附件区不列它；编辑评论把图删掉保存后也不列；附件记录留着'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  await openIssue(space, issue);
  await commentBox().click();
  await page.keyboard.type('acc 评论配图');
  await dispatch(commentBox(), 'paste', { files: [png('acc-cmt.png')] });
  await commentBox().locator('img').first().waitFor();
  await press(sendButton());
  const sent = await until(async () => (await commentsOf(issue)).find((c) => c.content.includes('acc 评论配图')), '评论没发出去');
  assert.deepEqual(sent.attachments.map((a) => [a.filename, a.embedded]), [['acc-cmt.png', true]], '评论的附件没有标成嵌入');
  const entry = page.locator(`[data-comment-id="${sent.id}"]`);
  await entry.locator('img').first().waitFor();
  assert.equal(await entry.locator('[data-attachment-id]').count(), 0, '评论正文里的图又在下面的附件区重复列了一遍');

  // 编辑评论，把图删掉再保存
  await press(entry.getByRole('button', { name: '更多', exact: true }));
  await press(page.getByRole('menuitem', { name: '编辑', exact: true }));
  const box = entry.getByRole('textbox', { name: '编辑', exact: true });
  await box.locator('img').first().waitFor();
  await box.locator('img').first().click();
  await page.keyboard.press('Backspace');
  await box.locator('img').waitFor({ state: 'detached' });
  await press(entry.getByRole('button', { name: '保存', exact: true }));
  const edited = await until(async () => (await commentsOf(issue)).find((c) => c.id === sent.id && c.revision > sent.revision && !c.content.includes('attachment://')), '编辑没存到服务端');
  assert.deepEqual(edited.attachments.map((a) => [a.filename, a.embedded]), [['acc-cmt.png', true]], '删图把评论的附件记录删了');
  await page.waitForTimeout(500);
  assert.equal(await entry.locator('[data-attachment-id]').count(), 0, '评论里的图删掉后冒到了评论下面的附件区');
});

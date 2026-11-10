// Team · 体验对齐 Multica 第五轮 · 粘贴与上传（桌面）：D-1560 ~ D-1566。
// D-1560 粘贴 VS Code / 终端复制的内容按 Markdown 解析；D-1561 光标在代码块里、整段是 JSON 时原样粘贴；D-1562 粘贴 / 拖进的图片先在光标处放上传占位、传完原位换成图片；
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

/** 记下页面里出现过的上传占位（传得快的时候肉眼看不见，用 MutationObserver 兜住） */
function watchPlaceholders(page) {
  return page.evaluate(() => {
    window.__accSeen = new Set();
    const scan = (root) => {
      if (!(root instanceof Element)) return;
      for (const el of root.matches('[data-upload-placeholder]') ? [root] : root.querySelectorAll('[data-upload-placeholder]')) {
        window.__accSeen.add(el.textContent || '');
      }
    };
    window.__accObserver?.disconnect();
    window.__accObserver = new MutationObserver((records) => {
      for (const r of records) {
        r.addedNodes.forEach(scan);
        if (r.type === 'characterData' || r.type === 'childList') scan(r.target instanceof Element ? r.target : r.target.parentElement);
      }
    });
    window.__accObserver.observe(document.body, { subtree: true, childList: true, characterData: true });
  });
}
const seenPlaceholders = (page) => page.evaluate(() => [...window.__accSeen]);

/** 点进描述，光标放到末尾 */
async function focusDescription() {
  await descEditor().waitFor();
  await descEditor().click();
  await page.keyboard.press('Control+End');
}

// VS Code 复制 Markdown 时剪贴板里的样子：text/html 只是语法高亮的 div / span 外壳，text/plain 才是内容
const VSCODE_HTML =
  '<meta charset="utf-8"><div style="color:#cccccc;background-color:#1f1f1f;font-family:Consolas,monospace;white-space:pre">' +
  '<div><span style="color:#569cd6"># acc-标题</span></div><div><span></span></div>' +
  '<div><span style="color:#cccccc">- 条目一</span></div><div><span style="color:#cccccc">- 条目二</span></div></div>';
const VSCODE_TEXT = '# acc-标题\n\n- 条目一\n- 条目二';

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

test(acc.case('D-1560', '粘贴 VS Code / 终端复制的 Markdown（html 只是语法高亮外壳）：描述、评论框、新建任务弹窗里都是标题和列表，不是一行一个代码块'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '' });
  await openIssue(space, issue);
  await focusDescription();
  await dispatch(descEditor(), 'paste', { data: { 'text/html': VSCODE_HTML, 'text/plain': VSCODE_TEXT } });
  await descEditor().locator('h1').filter({ hasText: 'acc-标题' }).waitFor();
  assert.equal(await descEditor().locator('li').count(), 2, '描述里没有变成两项列表');
  assert.equal(await descEditor().locator('pre').count(), 0, '描述里出现了代码块');
  const saved = await until(async () => {
    const d = (await getIssue(issue)).description;
    return d.includes('# acc-标题') && d.includes('- 条目二') && d;
  }, '服务端描述没有存成 Markdown', 8_000);
  assert.ok(!saved.includes('```'), `服务端描述里有代码围栏：${saved}`);

  await commentBox().click();
  await dispatch(commentBox(), 'paste', { data: { 'text/html': VSCODE_HTML, 'text/plain': VSCODE_TEXT } });
  await commentBox().locator('h1').filter({ hasText: 'acc-标题' }).waitFor();
  assert.equal(await commentBox().locator('li').count(), 2, '评论框里没有变成两项列表');
  assert.equal(await commentBox().locator('pre').count(), 0, '评论框里出现了代码块');

  await go(page, `#/team/${space.id}/issues`);
  await press(page.getByRole('main').getByRole('button', { name: '新建任务', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建任务' });
  const editor = dialog.getByRole('textbox', { name: '添加描述（支持 Markdown）…', exact: true });
  await editor.click();
  await dispatch(editor, 'paste', { data: { 'text/html': VSCODE_HTML, 'text/plain': VSCODE_TEXT } });
  await editor.locator('h1').filter({ hasText: 'acc-标题' }).waitFor();
  assert.equal(await editor.locator('pre').count(), 0, '新建任务弹窗里出现了代码块');
});

test(acc.case('D-1561', '光标在代码块里粘贴、或整段是 JSON：原样插入，不按 Markdown 解析'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '' });
  await openIssue(space, issue);
  await focusDescription();
  const enter = () => page.keyboard.press('Enter');
  await page.keyboard.type('```');
  await enter();
  // 带语义的网页 html（有 <h1>、<li>）粘进代码块，也只收 text/plain 原文
  await dispatch(descEditor(), 'paste', {
    data: { 'text/html': '<h1>acc 网页标题</h1><ul><li>acc 网页项</li></ul>', 'text/plain': '# acc 不是标题\n- acc 不是列表' },
  });
  const code = descEditor().locator('pre');
  await code.filter({ hasText: '# acc 不是标题' }).waitFor();
  assert.equal(await descEditor().locator('h1').count(), 0, '代码块里的粘贴被解析成了标题');
  assert.equal(await descEditor().locator('li').count(), 0, '代码块里的粘贴被解析成了列表');
  await until(async () => /```\n# acc 不是标题\n- acc 不是列表\n```/.test((await getIssue(issue)).description), '服务端描述里代码块内容不对', 8_000);

  // 整段是 JSON：粘到段落里也不解析 `**…**`
  await page.keyboard.press('Control+End');
  await page.keyboard.press('ArrowDown');
  await enter();
  await dispatch(descEditor(), 'paste', { data: { 'text/plain': '{"acc": "**not bold**", "n": [1, 2]}' } });
  await descEditor().getByText('**not bold**', { exact: false }).waitFor();
  assert.equal(await descEditor().locator('strong').count(), 0, 'JSON 里的 ** 被解析成了加粗');
});

test(acc.case('D-1562', '粘贴、拖进图片：先在光标处出现「正在上传 …」占位，传完原位换成图片，占位消失'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '前文' });
  await openIssue(space, issue);
  await focusDescription();
  await watchPlaceholders(page);
  await dispatch(descEditor(), 'paste', { files: [png('acc-ph.png')] });
  await descEditor().locator('img').first().waitFor();
  assert.equal(await placeholder().count(), 0, '传完了占位还在');
  assert.ok((await seenPlaceholders(page)).some((t) => t.includes('acc-ph.png')), '粘贴后没有出现过「正在上传 acc-ph.png」占位');

  await dispatch(descEditor(), 'drop', { files: [png('acc-ph-drop.png')] });
  await until(async () => (await descEditor().locator('img').count()) === 2, '拖进来的图没出现在描述里');
  assert.equal(await placeholder().count(), 0, '传完了占位还在');
  assert.ok((await seenPlaceholders(page)).some((t) => t.includes('acc-ph-drop.png')), '拖入后没有出现过「正在上传 acc-ph-drop.png」占位');
  // 占位不会被写进描述
  const saved = (await until(async () => {
    const d = (await getIssue(issue)).description;
    return d.includes('acc-ph-drop.png') && d;
  }, '服务端描述没存下', 8_000));
  assert.ok(!saved.includes('正在上传'), `占位被存进了描述：${saved}`);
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

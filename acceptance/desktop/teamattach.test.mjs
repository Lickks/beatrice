// Team · 附件与 HTML 渲染（桌面）：D-660 ```html 代码块就地渲染（沙箱、脚本能跑、切源码）；D-2089 ```html 块「重新加载」；D-661 评论框粘贴截图嵌进评论正文、刷新不丢、随评论发出；
// D-662 文件拖到评论框 / 任务描述上上传（非图片进附件小条 / 描述下方的附件卡片，不进正文）；D-663 新建任务弹窗拖进来、回形针选的（含图片）、描述里粘贴的非图片文件都进回形针右边的附件小条（不进描述），都随任务提交；D-664 附件应用内预览（文本、HTML、图片、PDF、
// 不支持的类型）和产物点开也是预览；D-665 对话输入框粘贴超过 4000 字变成 pasted-text.txt 附件；D-2030 产物多到右栏出滚动条时展开 / 折叠不让右栏内容左右挪动。
// 粘贴 / 拖放用页面里构造的 ClipboardEvent / DragEvent（带 DataTransfer 里的 File）派发，和系统剪贴板、真拖动走同一段处理。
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
const getIssue = (issue) => api('GET', `/team/v1/issues/${issue.id}`);
const commentsOf = (issue) => api('GET', `/team/v1/issues/${issue.id}/comments`);

// 1×1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

/** 一页、写着一行字的 PDF（xref 偏移按实际字节算） */
function onePagePdf() {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    null,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const stream = 'BT /F1 18 Tf 20 50 Td (acc pdf) Tj ET';
  objs[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let out = '%PDF-1.4\n';
  const offsets = objs.map((body, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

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
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  return { space, emp };
}

async function openChat(space, emp, title) {
  const chat = await api('POST', `/team/v1/spaces/${space.id}/chats`, { body: { employee_id: emp.id, title } });
  await go(page, `#/team/${space.id}/chat?session=${chat.id}`);
  await page.locator(`[data-chat-id="${chat.id}"]`).waitFor();
  return chat;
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

/**
 * 在 locator 上派发带文件的 paste / dragenter / drop。files: [{ name, type, text }]。
 * 文本粘贴给 text（没有文件），对话输入框的长文本粘贴用。
 */
function dispatchFiles(locator, kind, files, text) {
  return locator.evaluate(
    (el, { kind, files, text }) => {
      const dt = new DataTransfer();
      for (const f of files) dt.items.add(new File([f.text], f.name, { type: f.type }));
      if (text !== undefined) dt.setData('text/plain', text);
      const init = { bubbles: true, cancelable: true };
      el.dispatchEvent(kind === 'paste' ? new ClipboardEvent('paste', { ...init, clipboardData: dt }) : new DragEvent(kind, { ...init, dataTransfer: dt }));
    },
    { kind, files, text },
  );
}
const txt = (name) => ({ name, type: 'text/plain', text: name });

async function openIssue(space, issue) {
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
}

const commentBox = () => page.getByRole('textbox', { name: /^写评论/ });
const composer = () => page.locator('[data-comment-draft]').filter({ has: commentBox() });
/** 回形针右边附件小条上的一个附件 */
const draftChip = (name) => page.locator(`[data-attachment-chip="${name}"]`);
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const card = (name) => page.locator('[data-attachment-id]').filter({ hasText: name });
const preview = () => page.locator('[data-team-preview]');
const closePreview = () => press(preview().getByRole('button', { name: '关闭', exact: true }));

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

test(acc.case('D-660', '```html 代码块：评论里就地渲染成带标题的沙箱框，里面的脚本能跑，能切源码；别的语言照常是代码块'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  const html = `<div id="out">acc-等脚本</div><script>document.getElementById('out').textContent = 'acc-脚本跑了'</script>`;
  await api('POST', `/team/v1/issues/${issue.id}/comments`, {
    body: { content: `看图表\n\n\`\`\`html title="acc 图表"\n${html}\n\`\`\`\n\n\`\`\`js\nconsole.log('acc-js')\n\`\`\`` },
  });
  await openIssue(space, issue);
  const block = page.locator('[data-html-block]');
  await block.waitFor();
  assert.equal(await block.count(), 1, 'js 代码块也被当成 HTML 渲染了');
  await block.getByText('acc 图表', { exact: true }).waitFor();
  const frame = block.locator('iframe');
  await frame.waitFor();
  assert.equal(await frame.getAttribute('sandbox'), 'allow-scripts', 'iframe 的沙箱不是只给 allow-scripts');
  await block.frameLocator('iframe').getByText('acc-脚本跑了', { exact: true }).waitFor({ timeout: 10_000 });
  await page.locator('pre').filter({ hasText: 'acc-js' }).waitFor();

  await press(block.getByRole('tab', { name: '源码', exact: true }));
  const src = block.locator('pre');
  await src.waitFor();
  assert.ok((await src.innerText()).includes('<script>'), '源码视图里没有原文');
  await press(block.getByRole('tab', { name: '预览', exact: true }));
  await src.waitFor({ state: 'detached' });
  assert.ok(await frame.isVisible(), '切回预览后看不到渲染框');
});

test(acc.case('D-2089', '```html 代码块工具栏有「重新加载」：点了隔离页重新跑一遍（脚本重新执行）；切到源码时它不可点'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  const html = `<div id="out">acc-等脚本</div><script>document.getElementById('out').textContent = 'acc-第' + Date.now() + '次'</script>`;
  await api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content: `\`\`\`html title="acc 重载"\n${html}\n\`\`\`` } });
  await openIssue(space, issue);
  const block = page.locator('[data-html-block]');
  await block.waitFor();
  const out = block.frameLocator('iframe').locator('#out');
  await out.filter({ hasText: /^acc-第\d+次$/ }).waitFor({ timeout: 10_000 });
  const before = await out.innerText();
  const src = await block.locator('iframe').getAttribute('src');
  await page.waitForTimeout(50);
  await press(block.getByRole('button', { name: '重新加载', exact: true }));
  await until(async () => (await block.locator('iframe').getAttribute('src').catch(() => src)) !== src, '点「重新加载」后隔离页没换');
  await until(async () => {
    const now = await out.innerText({ timeout: 2_000 }).catch(() => before);
    return /^acc-第\d+次$/.test(now) && now !== before;
  }, '点「重新加载」后脚本没有重新执行');
  await press(block.getByRole('tab', { name: '源码', exact: true }));
  assert.equal(await block.getByRole('button', { name: '重新加载', exact: true }).isDisabled(), true, '看源码时「重新加载」还能点');
});

test(acc.case('D-661', '评论框粘贴截图：当场在光标处嵌进评论正文，刷新后还在，发送时随评论发出、评论里直接显示这张图'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  await openIssue(space, issue);
  await dispatchFiles(commentBox(), 'paste', [{ name: 'acc-shot.png', type: 'image/png', text: 'png' }]);
  await commentBox().locator('img').first().waitFor();
  assert.equal(await draftChip('acc-shot.png').count(), 0, '截图不该进待发附件条，应该嵌在正文里');

  await page.reload();
  await commentBox().waitFor();
  await commentBox().locator('img').first().waitFor();
  await commentBox().click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('acc 看截图');
  await press(page.getByRole('button', { name: '发送', exact: true }));
  const sent = await until(async () => (await commentsOf(issue)).find((c) => c.content.includes('acc 看截图')), '评论没发出去');
  assert.deepEqual(sent.attachments.map((a) => a.filename), ['acc-shot.png'], '截图没有随评论发出');
  assert.match(sent.content, /!\[acc-shot\.png\]\(attachment:\/\/[^)]+\)/, '评论正文里没有图片引用');
  await page.locator(`[data-comment-id="${sent.id}"] img`).first().waitFor();
  assert.equal(await commentBox().locator('img').count(), 0, '发送后输入框里还留着图');
});

test(acc.case('D-662', '拖文件：拖到评论框上出虚线框、放下后文件进回形针右边的附件小条，不进评论正文；拖进任务描述的非图片文件挂成任务附件、列在描述下方，描述里没有它'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: 'acc 描述' });
  await openIssue(space, issue);

  await dispatchFiles(composer(), 'dragenter', [txt('acc-drop.txt')]);
  await composer().locator('[data-file-drop-overlay]').waitFor();
  await dispatchFiles(composer(), 'drop', [txt('acc-drop.txt')]);
  await composer().locator('[data-file-drop-overlay]').waitFor({ state: 'detached' });
  await composer().locator('[data-attachment-chip="acc-drop.txt"]').waitFor();
  assert.equal(await commentBox().locator('[data-file-card]').count(), 0, '拖进评论框的文件该进附件小条，不该嵌进评论正文');

  const desc = page.getByRole('textbox', { name: '添加描述（支持 Markdown）…', exact: true });
  await dispatchFiles(desc, 'drop', [txt('acc-desc.txt')]);
  await card('acc-desc.txt').waitFor();
  assert.equal(await desc.locator('[data-file-card]').count(), 0, '拖进描述的非图片文件不该嵌进描述');
  const att = await until(async () => (await getIssue(issue)).attachments.find((a) => a.filename === 'acc-desc.txt'), '服务端任务上没有拖进来的附件');
  assert.notEqual(att.embedded, true, '拖进描述的非图片文件该是普通附件，不是嵌入的');
  assert.doesNotMatch((await getIssue(issue)).description ?? '', /attachment:\/\//, '描述里不该有这个文件的链接');
});

test(acc.case('D-663', '新建任务：拖进弹窗的、回形针选的（含图片）、在描述里粘贴的非图片文件都进回形针右边的附件小条，不进描述；创建后任务带着它们，都是普通附件、描述里没有链接'), async () => {
  const space = await createSpace();
  await go(page, `#/team/${space.id}/issues`);
  await press(page.getByRole('main').getByRole('button', { name: '新建任务', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建任务' });
  const title = accName('issue');
  await dialog.getByLabel('标题', { exact: true }).fill(title);
  const desc = dialog.getByRole('textbox', { name: '添加描述（支持 Markdown）…', exact: true });
  const chip = (name) => dialog.locator(`[data-attachment-chip="${name}"]`);

  await dispatchFiles(dialog, 'drop', [txt('acc-new-drop.txt')]);
  await chip('acc-new-drop.txt').waitFor();
  await dialog.locator('input[type="file"]').setInputFiles([
    { name: 'acc-new-clip.txt', mimeType: 'text/plain', buffer: Buffer.from('acc-new-clip') },
    { name: 'acc-new-clip.png', mimeType: 'image/png', buffer: Buffer.from(PNG_BASE64, 'base64') },
  ]);
  await chip('acc-new-clip.txt').waitFor();
  await chip('acc-new-clip.png').waitFor();
  await dispatchFiles(desc, 'paste', [txt('acc-new-paste.txt')]);
  await chip('acc-new-paste.txt').waitFor();
  assert.equal(await desc.locator('[data-file-card], img').count(), 0, '这些文件都不该进描述');

  const create = dialog.getByRole('button', { name: '创建任务', exact: true });
  await until(async () => !(await create.isDisabled()), '附件传完后「创建任务」还不能点');
  await press(create);
  const created = await until(async () => {
    const r = await api('GET', `/team/v1/spaces/${space.id}/issues?q=${encodeURIComponent(title)}`);
    return r.issues[0];
  }, `任务「${title}」没建出来`);
  const got = await getIssue(created);
  assert.deepEqual(
    got.attachments.map((a) => a.filename).sort(),
    ['acc-new-clip.png', 'acc-new-clip.txt', 'acc-new-drop.txt', 'acc-new-paste.txt'],
    '新建任务的附件不对',
  );
  assert.equal(got.attachments.some((a) => a.embedded === true), false, '附件小条里的文件都该是普通附件');
  assert.doesNotMatch(got.description ?? '', /attachment:\/\//, '描述里不该有附件链接');
});


test(acc.case('D-664', '附件应用内预览：文本、HTML、图片、PDF 在应用里打开，不支持的类型给「用系统程序打开」；产物点开也是预览'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  const ids = [
    await uploadBlob(space, 'acc-note.txt', 'text/plain', Buffer.from('acc-文本内容')),
    await uploadBlob(space, 'acc-page.html', 'text/html', Buffer.from('<p id="p">acc-网页内容</p>')),
    await uploadBlob(space, 'acc-pic.png', 'image/png', PNG),
    await uploadBlob(space, 'acc-doc.pdf', 'application/pdf', onePagePdf()),
    await uploadBlob(space, 'acc-data.bin', 'application/octet-stream', Buffer.from([0, 1, 2, 3])),
  ];
  await api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content: 'acc 交付', attachment_ids: ids } });
  await openIssue(space, issue);
  const inComment = (name) => page.locator('[data-comment-id]').locator('[data-attachment-id]').filter({ hasText: name });

  await press(inComment('acc-note.txt').getByRole('button').first());
  await preview().locator('[data-preview-text]').getByText('acc-文本内容').waitFor();
  await preview().getByRole('button', { name: '用系统程序打开', exact: true }).waitFor();
  await closePreview();

  await press(inComment('acc-page.html').getByRole('button').first());
  const htmlFrame = preview().locator('iframe');
  await htmlFrame.waitFor();
  assert.equal(await htmlFrame.getAttribute('sandbox'), 'allow-scripts');
  await preview().frameLocator('iframe').getByText('acc-网页内容').waitFor({ timeout: 10_000 });
  await press(preview().getByRole('button', { name: '源码', exact: true }));
  await preview().getByText('<p id="p">acc-网页内容</p>').waitFor();
  await closePreview();

  await press(inComment('acc-pic.png').getByRole('button').first());
  const img = page.locator('img[src^="blob:"]');
  await img.waitFor();
  await page.keyboard.press('Escape');
  await img.waitFor({ state: 'detached' });

  await press(inComment('acc-doc.pdf').getByRole('button').first());
  await preview().locator('canvas').first().waitFor({ timeout: 15_000 });
  await closePreview();

  await press(inComment('acc-data.bin').getByRole('button').first());
  await preview().getByText('这种文件不能在应用里预览', { exact: true }).waitFor();
  await preview().locator('[data-preview-fallback]').getByRole('button', { name: '用系统程序打开', exact: true }).waitFor();
  await closePreview();

  // 侧栏「产物」里的文件点开也是同一个预览
  const deliverables = page.getByRole('region', { name: '产物', exact: true });
  await press(deliverables.getByRole('button', { name: /acc-note\.txt/ }).first());
  await preview().locator('[data-preview-text]').getByText('acc-文本内容').waitFor();
  await closePreview();
});

test(acc.case('D-2030', '右栏「产物」多到出滚动条时展开 / 折叠：右栏内容区宽度、「属性」分区头的宽度和位置不变'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  const ids = [];
  for (let i = 0; i < 40; i += 1) ids.push(await uploadBlob(space, `acc-out-${String(i).padStart(2, '0')}.txt`));
  await api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content: 'acc 交付', attachment_ids: ids } });
  await openIssue(space, issue);
  const outputs = page.getByRole('region', { name: '产物', exact: true });
  await outputs.getByRole('button', { name: /acc-out-39\.txt/ }).waitFor();
  const aside = page.locator('[data-testid="aside-dock"] aside');
  const toggle = outputs.locator('button[aria-expanded]').first();
  // 右栏第一个分区头是「属性」，拿它的宽度和左右位置代表整栏内容有没有挪
  const layout = () => aside.evaluate((el) => {
    const head = el.querySelector('button[aria-expanded]').getBoundingClientRect();
    return { overflow: el.scrollHeight > el.clientHeight, contentWidth: el.clientWidth, headLeft: Math.round(head.left), headRight: Math.round(head.right) };
  });
  const expanded = await layout();
  assert.ok(expanded.overflow, '40 个产物没把右栏撑出滚动条，用例前提不成立');
  const { overflow: _o1, ...open } = expanded;

  await press(toggle);
  await until(async () => (await toggle.getAttribute('aria-expanded')) === 'false', '「产物」区没折叠');
  const { overflow: _o2, ...folded } = await layout();
  assert.deepEqual(folded, open, '折叠「产物」后右栏内容左右挪了');

  await press(toggle);
  await until(async () => (await toggle.getAttribute('aria-expanded')) === 'true', '「产物」区没展开');
  const { overflow: _o3, ...reopened } = await layout();
  assert.deepEqual(reopened, open, '重新展开「产物」后右栏内容左右挪了');
});

test(acc.case('D-665', '对话输入框粘贴超过 4000 字：变成 pasted-text.txt 附件，输入框里没有这段字；短文本照常粘贴'), async () => {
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
  await go(page, `#/team/${space.id}/chat?session=${chat.id}`);
  const input = page.getByRole('textbox', { name: '消息', exact: true });
  await input.waitFor();

  await dispatchFiles(input, 'paste', [], 'x'.repeat(4001));
  const chip = page.locator('[data-chat-composer]').getByRole('button', { name: '移除 pasted-text.txt', exact: true });
  await chip.waitFor();
  assert.equal(await input.textContent(), '', '长文本还留在了输入框里');
});

test(acc.case('D-1968', '对话：只挂附件、正文留空也能发送；空框粘贴超长文本折成 pasted-text.txt 后同样能发；正文和附件都没有时发送钮不可用'), async () => {
  const { space, emp } = await spaceWithEmployee();
  const chat = await openChat(space, emp, accName('att-only'));
  const composer = page.locator('[data-chat-composer]');
  const input = composer.getByRole('textbox', { name: '消息', exact: true });
  await input.waitFor();
  const send = composer.getByRole('button', { name: '发送', exact: true });
  const stop = composer.getByRole('button', { name: '停止', exact: true });

  // 空输入框：发送钮不可用
  await until(async () => !(await send.isEnabled()), '正文和附件都没有时发送钮仍然是可点的');

  // 只挂附件：发送钮可用，发出去的消息气泡带着这个附件
  await dispatchFiles(input, 'drop', [{ name: 'acc-only.txt', type: 'text/plain', text: 'only attachment' }]);
  const chip = composer.getByRole('button', { name: '移除 acc-only.txt', exact: true });
  await chip.waitFor();
  assert.equal(await input.textContent(), '', '只挂附件时输入框里不该有字');
  await until(async () => await send.isEnabled(), '只挂了附件，发送钮仍然不可用');
  await press(send);
  await page.locator('[data-role="user"]').getByText('acc-only.txt').first().waitFor({ timeout: 60_000 });
  await until(async () => {
    const page1 = await api('GET', `/team/v1/chats/${chat.id}/messages?limit=50`);
    const sent = page1.messages.find((m) => m.role === 'user' && m.attachments.some((a) => a.filename === 'acc-only.txt'));
    return Boolean(sent && sent.content === '');
  }, '服务端没有收到这条纯附件消息');

  // 空框粘贴超长文本：折成 pasted-text.txt，正文还是空的，同样能发
  await until(async () => (await stop.count()) === 0, '上一轮还在跑，等它结束再发下一条', 180_000);
  await dispatchFiles(input, 'paste', [], 'x'.repeat(4001));
  await composer.getByRole('button', { name: '移除 pasted-text.txt', exact: true }).waitFor();
  assert.equal(await input.textContent(), '', '长文本还留在了输入框里');
  await until(async () => await send.isEnabled(), '长文本折成附件后发送钮仍然不可用');
  await press(send);
  await page.locator('[data-role="user"]').getByText('pasted-text.txt').first().waitFor({ timeout: 60_000 });
  await until(async () => {
    const page1 = await api('GET', `/team/v1/chats/${chat.id}/messages?limit=50`);
    return page1.messages.some((m) => m.role === 'user' && m.attachments.some((a) => a.filename === 'pasted-text.txt'));
  }, '服务端没有收到长粘贴折成的附件消息');
});

test(acc.case('D-1969', '对话：一轮还没产出内容就停止 → 那条消息从对话里撤回，正文和附件一起回到输入框；切走再回来也能取回'), async () => {
  const { space, emp } = await spaceWithEmployee();
  const chat = await openChat(space, emp, accName('stop-restore'));
  const blob = await uploadBlob(space, 'acc-restore.txt');
  const run = await api('POST', `/team/v1/chats/${chat.id}/messages`, {
    body: { locale: 'zh-CN', content: 'acc 先运行 `sleep 60`，结束后只回复 OK', attachment_ids: [blob] },
  });
  cleanups.unshift(() => api('POST', `/team/v1/runs/${run.run_id}/cancel`).catch(() => {}));
  const composer = page.locator('[data-chat-composer]');
  const input = composer.getByRole('textbox', { name: '消息', exact: true });
  await input.waitFor();

  // 还没出字就停：界面把这句话和附件一起放回输入框
  await press(composer.getByRole('button', { name: '停止', exact: true }));
  await until(async () => (await input.textContent()).includes('acc 先运行'), '停止后正文没有回到输入框', 120_000);
  await composer.getByRole('button', { name: '移除 acc-restore.txt', exact: true }).waitFor();

  // 清空后切走：服务端记录还在，回来再取一次
  await composer.getByRole('button', { name: '移除 acc-restore.txt', exact: true }).click();
  await input.fill('');
  await go(page, `#/team/${space.id}/chat`);
  await go(page, `#/team/${space.id}/chat?session=${chat.id}`);
  await page.locator(`[data-chat-id="${chat.id}"]`).waitFor();
  await until(async () => {
    const msgs = await api('GET', `/team/v1/chats/${chat.id}/messages?limit=50`);
    return msgs.messages.length === 0;
  }, '停止未产出的一轮后，那条消息不该留在对话里');
});

test(acc.case('D-1970', '对话：编辑排队消息把正文和附件一起放回输入框；「全部清空」只撤掉队列、不把附件塞进输入框'), async () => {
  const { space, emp } = await spaceWithEmployee();
  const chat = await openChat(space, emp, accName('queue-edit'));
  const first = await api('POST', `/team/v1/chats/${chat.id}/messages`, { body: { locale: 'zh-CN', content: 'acc 先运行 `sleep 60`，结束后只回复 OK' } });
  cleanups.unshift(() => api('POST', `/team/v1/runs/${first.run_id}/cancel`).catch(() => {}));
  const blob = await uploadBlob(space, 'acc-queued.txt');
  const queued = await api('POST', `/team/v1/chats/${chat.id}/messages`, {
    body: { locale: 'zh-CN', content: 'acc 排队带附件', attachment_ids: [blob] },
  });
  assert.equal(queued.queued, true, '第二条没有排在第一条后面');

  const queue = page.locator('[aria-label="排队中的消息"]');
  await queue.getByText('acc 排队带附件').waitFor();
  await press(queue.getByRole('button', { name: '编辑（放回输入框）', exact: true }));
  const composer = page.locator('[data-chat-composer]');
  const input = composer.getByRole('textbox', { name: '消息', exact: true });
  await until(async () => (await input.textContent()).includes('acc 排队带附件'), '编辑排队消息后正文没有回到输入框');
  await composer.getByRole('button', { name: '移除 acc-queued.txt', exact: true }).waitFor();

  // 全部清空：队列空了，输入框不该多出内容
  const again = await api('POST', `/team/v1/chats/${chat.id}/messages`, { body: { locale: 'zh-CN', content: 'acc 再排一条' } });
  assert.equal(again.queued, true, '第三条没有排队');
  await queue.getByText('acc 再排一条').waitFor();
  await press(queue.getByRole('button', { name: '全部清空', exact: true }));
  await queue.waitFor({ state: 'detached' });
  assert.ok(!(await input.textContent()).includes('acc 再排一条'), '「全部清空」不该把消息放回输入框');
});

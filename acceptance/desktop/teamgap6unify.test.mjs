// Team · 体验对齐 Multica 第六轮 · 文档类入口统一（桌面）：D-1780 ~ D-1791。
// 文档类入口（评论框、回复框、编辑评论、任务描述含外圈、新建任务弹窗两种模式、项目描述、新建项目描述）里，
// 回形针选的、拖到外圈的文件（含图片），以及粘贴 / 拖进正文的非图片，都进回形针右边的附件小条，按普通附件提交；只有粘贴 / 拖进正文的图片嵌在光标处。
// 任务描述那里没有小条：文件传完直接挂成任务附件，列在描述下方。
// 粘贴 / 拖放用页面里构造的 ClipboardEvent / DragEvent（带 DataTransfer 里的 File）派发，回形针用选文件框，和真操作走同一段处理。
// 团队空间、任务、评论、项目经控制面对外接口准备，收尾删团队空间（项目、上传的文件随之删除）。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, press, test, USER, WEEKLY } from './desktop.mjs';

const weekly = { skip: !WEEKLY && '每周档' };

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
const getProject = (project) => api('GET', `/team/v1/projects/${project.id}`);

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

// 1×1 PNG
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const PNG = Buffer.from(PNG_BASE64, 'base64');

/** 往 locator 派发 paste / drop：files 是 [{ name, type, base64? , text?, size? }] */
function dispatch(locator, kind, files) {
  return locator.evaluate(
    (el, { kind, files }) => {
      const dt = new DataTransfer();
      for (const f of files) {
        const body = f.base64 ? Uint8Array.from(atob(f.base64), (c) => c.charCodeAt(0)) : f.size ? new Uint8Array(f.size) : f.text ?? f.name;
        dt.items.add(new File([body], f.name, { type: f.type }));
      }
      const init = { bubbles: true, cancelable: true };
      el.dispatchEvent(kind === 'paste' ? new ClipboardEvent('paste', { ...init, clipboardData: dt }) : new DragEvent(kind, { ...init, dataTransfer: dt }));
    },
    { kind, files },
  );
}
const png = (name) => ({ name, type: 'image/png', base64: PNG_BASE64 });
const txt = (name) => ({ name, type: 'text/plain', text: name });


/** 回形针右边附件小条上的附件；给了名字只找那一个 */
const draftChip = (name) => page.locator(name ? `[data-attachment-chip="${name}"]` : '[data-attachment-chip]');
/** 传完的附件：小条上的文件名是能点开预览的按钮 */
const uploadedChip = (root, name) => root.locator(`[data-attachment-chip="${name}"]`).getByRole('button', { name, exact: true });
const fileCard = (editor, name) => editor.locator('[data-file-card]').filter({ hasText: name });
const listed = (name) => page.locator('[data-attachment-id]').filter({ hasText: name });
const file = (name) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(name) });

/** 编辑器内容按顺序拆成「文字 / 卡片」，用来断言文件插在哪 */
const sequence = (editor) =>
  editor.evaluate((root) => {
    const out = [];
    const walk = (node) => {
      if (node.nodeType === 3) {
        const t = (node.textContent || '').replace(/[\u200b\ufeff]/g, '').trim();
        if (t) out.push(t);
      } else if (node instanceof Element) {
        if (node.matches('[data-file-card]')) out.push('卡片');
        else if (node.tagName === 'IMG') out.push('图');
        else node.childNodes.forEach(walk);
      }
    };
    walk(root);
    return out;
  });

const commentBox = () => page.getByRole('textbox', { name: /^写评论/ });
const composer = () => page.locator('[data-comment-draft]').filter({ has: commentBox() });
const descEditor = () => page.getByRole('textbox', { name: '添加描述（支持 Markdown）…', exact: true });
const issueBar = () => page.locator('[data-issue-reactions]');
const issueDialog = () => page.getByRole('dialog', { name: '新建任务' });
const issueDesc = () => issueDialog().getByRole('textbox', { name: '添加描述（支持 Markdown）…', exact: true });
const projectEditor = () => page.getByRole('textbox', { name: '写点项目背景、目标、约定……', exact: true });
const projectDialog = () => page.getByRole('dialog', { name: '新建项目' });
const projectDesc = () => projectDialog().getByRole('textbox', { name: '描述', exact: true });
const thread = (root) => page.locator(`[data-thread="${root.id}"]`);
const replyBox = (root) => thread(root).getByRole('textbox', { name: '回复…' });

const postComment = (issue, content, parent_id) => api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content, parent_id } });
const getComments = (issue) => api('GET', `/team/v1/issues/${issue.id}/comments`);

async function openIssue(space, issue) {
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
}

async function openIssueDialog(space) {
  await go(page, `#/team/${space.id}/issues`);
  await press(page.getByRole('main').getByRole('button', { name: '新建任务', exact: true }));
  await issueDialog().waitFor();
}

async function createdIssue(space, title) {
  return until(async () => (await api('GET', `/team/v1/spaces/${space.id}/issues?q=${encodeURIComponent(title)}`)).issues[0], `任务「${title}」没建出来`);
}

/** 在编辑器里打 AB，把光标放在 A、B 之间 */
async function typeABCaretMiddle(editor) {
  await editor.click();
  await page.keyboard.type('AB');
  await page.keyboard.press('ArrowLeft');
}

const embeddedOf = (got) => got.attachments.map((a) => [a.filename, a.embedded]).sort();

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

test(acc.case('D-1780', '评论框：打「AB」、光标放在 A 和 B 之间，点回形针选一个文件、往评论框外圈拖一张图 → 都进回形针右边的附件小条，正文还是「AB」；再往正文里粘贴一张图 → 图插在 A、B 之间；发送 → 小条里的两个是普通附件，粘贴的图是嵌入的'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  await openIssue(space, issue);
  await typeABCaretMiddle(commentBox());

  await composer().locator('input[type="file"]').setInputFiles(file('acc-clip.txt'));
  await uploadedChip(composer(), 'acc-clip.txt').waitFor();
  await dispatch(composer(), 'drop', [png('acc-ring.png')]);
  await uploadedChip(composer(), 'acc-ring.png').waitFor();
  assert.deepEqual(await sequence(commentBox()), ['AB'], '回形针选的、拖到外圈的文件不该进正文');
  await dispatch(commentBox(), 'paste', [png('acc-paste.png')]);
  await commentBox().locator('img').first().waitFor();
  assert.deepEqual(await sequence(commentBox()), ['A', '图', 'B'], '粘贴的图没插在光标处');
  assert.equal(await draftChip('acc-paste.png').count(), 0, '粘贴进正文的图不该进附件小条');

  await press(composer().getByRole('button', { name: '发送', exact: true }));
  const sent = await until(async () => (await getComments(issue))[0], '评论没发出去');
  assert.deepEqual(
    embeddedOf(sent),
    [['acc-clip.txt', false], ['acc-paste.png', true], ['acc-ring.png', false]],
    '评论附件不对：小条里的该是普通附件，粘贴的图该是嵌入的',
  );
  assert.doesNotMatch(sent.content, /\[acc-clip\.txt\]\(attachment:/, '小条里的文件不该写进评论正文');
  assert.match(sent.content, /!\[[^\]]*\]\(attachment:\/\/[^)]+\)/, '评论正文里没有粘贴的图');
});

test(acc.case('D-1781', '评论框里打了「AB」没发，刷新页面后不点评论框，直接点回形针选文件、再往评论框外圈拖一个文件 → 两个都在附件小条里，顺序是选的在前、拖的在后，正文还是「AB」'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  await openIssue(space, issue);
  await commentBox().click();
  await page.keyboard.type('AB');
  await page.waitForTimeout(1500);
  await page.reload();
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
  await until(async () => ((await commentBox().innerText().catch(() => '')) || '').includes('AB'), '刷新后草稿没了');

  await composer().locator('input[type="file"]').setInputFiles(file('acc-first.txt'));
  await uploadedChip(composer(), 'acc-first.txt').waitFor();
  await dispatch(composer(), 'drop', [txt('acc-second.txt')]);
  await uploadedChip(composer(), 'acc-second.txt').waitFor();
  assert.deepEqual(await sequence(commentBox()), ['AB'], '文件不该进正文');
  const names = await composer().locator('[data-attachment-chip]').evaluateAll((els) => els.map((el) => el.getAttribute('data-attachment-chip')));
  assert.deepEqual(names, ['acc-first.txt', 'acc-second.txt'], `两个文件的顺序不对：${names}`);
});

test(acc.case('D-1782', '讨论底部的回复框：点开、打「AB」，往这条讨论的回复框外圈拖入文件 → 进回复框的附件小条，正文还是「AB」；发送 → 回复带着这个普通附件'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  const root = await postComment(issue, '/note acc-讨论首条');
  await openIssue(space, issue);

  await press(thread(root).getByRole('button', { name: '回复…', exact: true }));
  await replyBox(root).waitFor();
  await until(() => replyBox(root).evaluate((el) => el === document.activeElement), '点进去后光标没落进回复框');
  await page.keyboard.type('AB');
  const draft = thread(root).locator('[data-comment-draft]');
  await dispatch(draft, 'drop', [txt('acc-reply-ring.txt')]);
  await uploadedChip(draft, 'acc-reply-ring.txt').waitFor();
  assert.deepEqual(await sequence(replyBox(root)), ['AB'], '拖入的文件不该进回复正文');

  await press(thread(root).getByRole('button', { name: '发送', exact: true }));
  const reply = await until(async () => (await getComments(issue)).find((c) => c.parent_id === root.id), '回复没发出去');
  assert.deepEqual(embeddedOf(reply), [['acc-reply-ring.txt', false]], '回复附件该是普通附件');
});

test(acc.case('D-1783', '编辑已有评论：编辑框外圈拖入一个文件、再点回形针选一个 → 都进编辑框的附件小条，不进正文；保存 → 两个附件都是普通附件，评论正文没有链接，评论卡片下面列出这两个附件'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  const original = await postComment(issue, '/note acc 原文');
  await openIssue(space, issue);
  const card = page.locator(`[data-comment-id="${original.id}"]`);
  await press(card.getByRole('button', { name: '更多', exact: true }));
  await press(page.getByRole('menuitem', { name: '编辑', exact: true }));
  const box = card.getByRole('textbox', { name: '编辑', exact: true });
  await box.waitFor();
  const draft = card.locator('[data-comment-draft]');

  await dispatch(draft, 'drop', [txt('acc-edit-drop.txt')]);
  await uploadedChip(draft, 'acc-edit-drop.txt').waitFor();
  await draft.locator('input[type="file"]').setInputFiles(file('acc-edit-clip.txt'));
  await uploadedChip(draft, 'acc-edit-clip.txt').waitFor();
  assert.equal(await box.locator('[data-file-card]').count(), 0, '文件不该嵌进编辑框正文');

  await press(card.getByRole('button', { name: '保存', exact: true }));
  const saved = await until(async () => {
    const c = (await getComments(issue)).find((x) => x.id === original.id);
    return c && c.attachments?.length === 2 ? c : null;
  }, '保存后评论没带上两个附件');
  assert.deepEqual(embeddedOf(saved), [['acc-edit-clip.txt', false], ['acc-edit-drop.txt', false]], '编辑评论加的文件该是普通附件');
  assert.doesNotMatch(saved.content, /attachment:\/\//, '评论正文里不该有附件链接');
  await until(async () => (await card.locator('[data-attachment-id]').count()) === 2, '评论卡片下面没列出这两个附件');
});

test(acc.case('D-1784', '任务描述：光标放在「AB」之间，点描述下面一行的回形针选文件、往描述区外圈（含那一行）拖入图 → 都直接挂成任务附件、列在描述下方，描述还是「AB」；两个附件都是普通附件'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '' });
  await openIssue(space, issue);
  await typeABCaretMiddle(descEditor());

  await issueBar().locator('input[type="file"]').setInputFiles(file('acc-desc-clip.txt'));
  await listed('acc-desc-clip.txt').waitFor();
  await dispatch(issueBar(), 'drop', [png('acc-desc-ring.png')]);
  await listed('acc-desc-ring.png').waitFor();
  assert.deepEqual(await sequence(descEditor()), ['AB'], '回形针选的、拖到外圈的文件不该进描述');

  const got = await until(async () => {
    const g = await getIssue(issue);
    return g.attachments.length === 2 && g.description.includes('AB') ? g : null;
  }, '服务端任务没挂上两个附件', 20_000);
  assert.deepEqual(embeddedOf(got), [['acc-desc-clip.txt', false], ['acc-desc-ring.png', false]], '描述下方加的附件该是普通附件');
  assert.doesNotMatch(got.description, /attachment:\/\//, `描述里不该有附件链接：${got.description}`);
});

test(acc.case('D-1785', '任务描述里已经有「AB」，打开任务后不点描述，直接点描述下面的回形针选文件 → 列在描述下方，描述不变；附件是普通附件'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: 'AB' });
  await openIssue(space, issue);
  await descEditor().waitFor();

  await issueBar().locator('input[type="file"]').setInputFiles(file('acc-desc-tail.txt'));
  await listed('acc-desc-tail.txt').waitFor();
  assert.deepEqual(await sequence(descEditor()), ['AB'], '回形针选的文件不该进描述');
  const got = await until(async () => {
    const g = await getIssue(issue);
    return g.attachments.length === 1 ? g : null;
  }, '服务端任务没有这个附件', 20_000);
  assert.deepEqual(embeddedOf(got), [['acc-desc-tail.txt', false]], '附件该是普通附件');
  assert.equal(got.description, 'AB', `描述不该变：${got.description}`);
});

test(acc.case('D-1786', '新建任务弹窗（手动）：描述里打「AB」，点回形针选文件、往弹窗边缘拖入一张图 → 都进回形针右边的附件小条，描述还是「AB」；创建 → 两个附件都是普通附件，描述里没有链接'), async () => {
  const space = await createSpace();
  await openIssueDialog(space);
  const title = accName('issue');
  await issueDialog().getByLabel('标题', { exact: true }).fill(title);
  await typeABCaretMiddle(issueDesc());

  await issueDialog().locator('input[type="file"]').setInputFiles(file('acc-dlg-clip.txt'));
  await uploadedChip(issueDialog(), 'acc-dlg-clip.txt').waitFor();
  await dispatch(issueDialog(), 'drop', [png('acc-dlg-ring.png')]);
  await uploadedChip(issueDialog(), 'acc-dlg-ring.png').waitFor();
  assert.deepEqual(await sequence(issueDesc()), ['AB'], '回形针选的、拖到弹窗边缘的文件不该进描述');

  await press(issueDialog().getByRole('button', { name: '创建任务', exact: true }));
  const got = await getIssue(await createdIssue(space, title));
  assert.deepEqual(embeddedOf(got), [['acc-dlg-clip.txt', false], ['acc-dlg-ring.png', false]], '新任务的附件该是普通附件');
  assert.doesNotMatch(got.description ?? '', /attachment:\/\//, `描述里不该有附件链接：${got.description}`);
});

test(acc.case('D-1787', '新建任务弹窗切到「用数字员工创建」：输入框里打「AB」，点回形针选文件、往弹窗拖入一个文件 → 都进回形针右边的附件小条，输入框还是「AB」；收尾关掉不提交'), async () => {
  const space = await createSpace();
  cleanups.push(() => page.evaluate(() => localStorage.setItem('beatrice.team.createIssueMode', 'manual')).catch(() => {}));
  await openIssueDialog(space);
  await press(issueDialog().getByRole('button', { name: '用数字员工创建', exact: true }));
  const dialog = page.getByRole('dialog', { name: '用数字员工创建' });
  await dialog.waitFor();
  const box = dialog.getByRole('textbox', { name: /^告诉数字员工要做什么/ });
  await typeABCaretMiddle(box);

  await dialog.locator('input[type="file"]').setInputFiles(file('acc-quick-clip.txt'));
  await uploadedChip(dialog, 'acc-quick-clip.txt').waitFor();
  await dispatch(dialog, 'drop', [txt('acc-quick-drop.txt')]);
  await uploadedChip(dialog, 'acc-quick-drop.txt').waitFor();
  assert.deepEqual(await sequence(box), ['AB'], '文件不该进输入框正文');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
});

test(acc.case('D-1788', '项目详情描述：光标放在「AB」之间，点描述下面的回形针选文件 → 卡片插在 A、B 之间；往回形针那一行（描述区外圈）拖入图 → 也插在光标处；等自动保存后服务端项目描述有两个引用，A、B 之间是文件链接'), async () => {
  const space = await createSpace();
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj'), description: '' } });
  await go(page, `#/team/${space.id}/projects/${project.id}`);
  await projectEditor().waitFor();
  await typeABCaretMiddle(projectEditor());

  await page.getByRole('main').locator('input[type="file"]').setInputFiles(file('acc-proj-clip.txt'));
  await fileCard(projectEditor(), 'acc-proj-clip.txt').waitFor();
  assert.deepEqual(await sequence(projectEditor()), ['A', '卡片', 'B'], '回形针选的文件没插在光标处');
  await dispatch(page.getByRole('main').locator('input[type="file"]').locator('..'), 'drop', [png('acc-proj-ring.png')]);
  await projectEditor().locator('img').first().waitFor();

  const got = await until(async () => {
    const p = await getProject(project);
    return /acc-proj-clip/.test(p.description ?? '') && /!\[[^\]]*\]\(attachment:/.test(p.description ?? '') ? p : null;
  }, '自动保存后项目描述里没有两个引用', 20_000);
  assert.match(got.description, /A[\s\S]*\[acc-proj-clip\.txt\]\(attachment:\/\/[^)]+\)[\s\S]*B/, `链接不在 A、B 之间：${got.description}`);
});

test(acc.case('D-1789', '新建项目弹窗：描述里打「AB」、光标放中间，点回形针选文件 → 卡片插在 A、B 之间；往弹窗拖入一个文件 → 也插在光标处；传完创建 → 项目描述里有两个文件链接'), async () => {
  const space = await createSpace();
  await go(page, `#/team/${space.id}/projects`);
  await press(page.getByRole('button', { name: '新建项目' }).first());
  await projectDialog().waitFor();
  await projectDialog().getByLabel('名称', { exact: true }).fill(accName('proj'));
  await typeABCaretMiddle(projectDesc());

  await projectDialog().locator('input[type="file"]').setInputFiles(file('acc-np-clip.txt'));
  await fileCard(projectDesc(), 'acc-np-clip.txt').waitFor();
  assert.deepEqual(await sequence(projectDesc()), ['A', '卡片', 'B'], '回形针选的文件没插在光标处');
  await dispatch(projectDialog(), 'drop', [txt('acc-np-drop.txt')]);
  await fileCard(projectDesc(), 'acc-np-drop.txt').waitFor();

  const create = projectDialog().getByRole('button', { name: '创建', exact: true });
  await until(async () => !(await create.isDisabled()), '传完后「创建」仍不可点');
  await press(create);
  await page.waitForFunction(() => /#\/team\/[^/]+\/projects\/tpj_/.test(location.hash));
  const projectId = page.url().match(/projects\/(tpj_[^/?#]+)/)[1];
  const got = await getProject({ id: projectId });
  assert.match(got.description ?? '', /A[\s\S]*\[acc-np-clip\.txt\]\(attachment:\/\/[^)]+\)[\s\S]*B/, `回形针的链接不在 A、B 之间：${got.description}`);
  assert.match(got.description ?? '', /\[acc-np-drop\.txt\]\(attachment:\/\/[^)]+\)/, '拖入的文件链接不在项目描述里');
});

test(acc.case('D-1791', '评论框里点回形针选大文件：附件小条上转圈，传的时候「发送」按不了、旁边写「有文件还没传完…」；传完小条上是文件名，才能发送'), weekly, async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  await openIssue(space, issue);
  await commentBox().click();
  await page.keyboard.type('acc 大文件');
  await composer().locator('input[type="file"]').setInputFiles({ name: 'acc-clip-big.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(48 * 1024 * 1024) });
  await draftChip('acc-clip-big.bin').first().waitFor({ timeout: 5_000 });
  const send = composer().getByRole('button', { name: '发送', exact: true });
  assert.equal(await send.isDisabled(), true, '上传中「发送」还能点');
  await composer().getByText('有文件还没传完', { exact: false }).first().waitFor();

  await uploadedChip(composer(), 'acc-clip-big.bin').waitFor({ timeout: 120_000 });
  assert.equal(await commentBox().locator('[data-file-card]').count(), 0, '文件不该嵌进正文');
  await until(async () => !(await send.isDisabled()), '传完后「发送」仍不可点');
});

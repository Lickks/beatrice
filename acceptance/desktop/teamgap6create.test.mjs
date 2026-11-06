// Team · 体验对齐 Multica 第六轮 · 新建入口（桌面）：D-1690 ~ D-1697。
// D-1690 新建任务草稿恢复后，描述里粘贴的图照样绑到新任务；D-1691 拖进弹窗、回形针选的文件嵌在描述里，也跟着草稿恢复；
// D-1692 项目详情描述粘贴 / 拖入走上传占位，占位不被自动保存存出去；D-1693 新建项目弹窗的描述是富文本（列表、@ 任务）；
// D-1694 新建项目弹窗里粘贴文件走上传占位，传完才能创建；D-1695 新建任务描述里拖入的文件成文件卡片、不进待提交附件条；
// D-1696 新建任务描述里文件还在上传时不能创建；D-1697 来源上下文卡片 / 快照查看器不把嵌入的附件单列；
// D-2122 同一项目同一父任务下已有同名没结束的任务时不建第二条，提示「已有同名任务」并能「查看」那条。
// 粘贴 / 拖放用页面里构造的 ClipboardEvent / DragEvent（带 DataTransfer 里的 File）派发，和系统剪贴板、真拖动走同一段处理。
// 团队空间、任务、评论经控制面对外接口准备，收尾删团队空间（项目、上传的文件随之删除）。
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
const big = (name) => ({ name, type: 'application/octet-stream', size: 48 * 1024 * 1024 }); // 48 MB，上传要几秒，够看到占位期间的状态

/** 记下页面里出现过的上传占位（传得快的时候肉眼看不见，用 MutationObserver 兜住） */
function watchPlaceholders() {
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
const seenPlaceholders = () => page.evaluate(() => [...window.__accSeen]);

const placeholder = () => page.locator('[data-upload-placeholder]');
const draftChip = (name) => page.locator(`[data-draft-attachment="${name}"]`);
/** 编辑器里这个文件的文件卡片 */
const fileCard = (editor, name) => editor.locator('[data-file-card]').filter({ hasText: name });
const listed = (name) => page.locator('[data-attachment-id]').filter({ hasText: name });
const issueDialog = () => page.getByRole('dialog', { name: '新建任务' });
const issueDesc = () => issueDialog().getByRole('textbox', { name: '添加描述（支持 Markdown）…', exact: true });
const projectEditor = () => page.getByRole('textbox', { name: '写点项目背景、目标、约定……', exact: true });
const projectDialog = () => page.getByRole('dialog', { name: '新建项目' });
const projectDesc = () => projectDialog().getByRole('textbox', { name: '描述', exact: true });
const projectCreateButton = () => projectDialog().getByRole('button', { name: '创建', exact: true });

async function openIssueDialog(space) {
  await go(page, `#/team/${space.id}/issues`);
  await press(page.getByRole('main').getByRole('button', { name: '新建任务', exact: true }));
  await issueDialog().waitFor();
}

async function createdIssue(space, title) {
  return until(async () => (await api('GET', `/team/v1/spaces/${space.id}/issues?q=${encodeURIComponent(title)}`)).issues[0], `任务「${title}」没建出来`);
}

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

test(acc.case('D-1690', '新建任务：描述里粘贴一张图，关掉弹窗再打开（草稿恢复）→ 图还在描述里；点「创建任务」→ 服务端任务描述引用这张图，附件是嵌入的，附件列表里不重复列出'), async () => {
  const space = await createSpace();
  await openIssueDialog(space);
  const title = accName('issue');
  await issueDialog().getByLabel('标题', { exact: true }).fill(title);
  await issueDesc().click();
  await page.keyboard.type('acc 草稿配图');
  await dispatch(issueDesc(), 'paste', [png('acc-draft.png')]);
  await issueDesc().locator('img').first().waitFor();
  assert.equal(await draftChip('acc-draft.png').count(), 0, '描述里粘贴的图不该进待提交附件条');

  await press(issueDialog().getByRole('button', { name: '关闭', exact: true }));
  await issueDialog().waitFor({ state: 'detached' });
  await press(page.getByRole('main').getByRole('button', { name: '新建任务', exact: true }));
  await issueDialog().getByText('已恢复上次没提交的草稿', { exact: true }).waitFor();
  await issueDesc().locator('img').first().waitFor();

  await press(issueDialog().getByRole('button', { name: '创建任务', exact: true }));
  const created = await createdIssue(space, title);
  const got = await getIssue(created);
  assert.match(got.description, /!\[[^\]]*\]\(attachment:\/\/[^)]+\)/, '服务端任务描述里没有这张图的引用');
  assert.deepEqual(got.attachments.map((a) => [a.filename, a.embedded]), [['acc-draft.png', true]], '恢复草稿后创建，图没有作为嵌入附件绑到新任务');
  await go(page, `#/team/${space.id}/issues/${created.id}`);
  await page.locator('img').first().waitFor();
  assert.equal(await listed('acc-draft.png').count(), 0, '描述里有图，下面的附件列表又列了一遍');
});

test(acc.case('D-1691', '新建任务：拖进弹窗、回形针选的文件和描述里粘贴的图，都嵌在描述里；关掉再打开（草稿恢复）→ 两个文件卡片和图还在、没有待提交附件条；点「创建任务」→ 任务带着三个附件、都是嵌入的'), async () => {
  const space = await createSpace();
  await openIssueDialog(space);
  const title = accName('issue');
  await issueDialog().getByLabel('标题', { exact: true }).fill(title);
  await dispatch(issueDialog(), 'drop', [txt('acc-keep-drop.txt')]);
  await fileCard(issueDesc(), 'acc-keep-drop.txt').waitFor();
  await issueDialog().locator('input[type="file"]').setInputFiles({ name: 'acc-keep-clip.txt', mimeType: 'text/plain', buffer: Buffer.from('acc-keep-clip') });
  await fileCard(issueDesc(), 'acc-keep-clip.txt').waitFor();
  await issueDesc().click();
  await dispatch(issueDesc(), 'paste', [png('acc-keep.png')]);
  await issueDesc().locator('img').first().waitFor();

  await press(issueDialog().getByRole('button', { name: '关闭', exact: true }));
  await issueDialog().waitFor({ state: 'detached' });
  await press(page.getByRole('main').getByRole('button', { name: '新建任务', exact: true }));
  await issueDialog().getByText('已恢复上次没提交的草稿', { exact: true }).waitFor();
  await fileCard(issueDesc(), 'acc-keep-drop.txt').waitFor();
  await fileCard(issueDesc(), 'acc-keep-clip.txt').waitFor();
  await issueDesc().locator('img').first().waitFor();
  assert.equal(await issueDialog().locator('[data-draft-attachment]').count(), 0, '文件都嵌在描述里，不该有待提交附件条');

  await press(issueDialog().getByRole('button', { name: '创建任务', exact: true }));
  const created = await createdIssue(space, title);
  const got = await getIssue(created);
  assert.deepEqual(
    got.attachments.map((a) => [a.filename, a.embedded]).sort(),
    [['acc-keep-clip.txt', true], ['acc-keep-drop.txt', true], ['acc-keep.png', true]],
    '恢复草稿后创建，任务的附件不对',
  );
});

test(acc.case('D-1692', '项目详情描述粘贴 / 拖入文件：先在光标处出现上传占位，传完换成图片 / 文件卡片；传的时候自动保存不会把占位存进描述'), weekly, async () => {
  const space = await createSpace();
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj'), description: '前文' } });
  await go(page, `#/team/${space.id}/projects/${project.id}`);
  await projectEditor().waitFor();
  await projectEditor().click();
  await page.keyboard.press('Control+End');
  await watchPlaceholders();
  await dispatch(projectEditor(), 'paste', [png('acc-ph.png')]);
  await projectEditor().locator('img').first().waitFor();
  assert.ok((await seenPlaceholders()).some((t) => t.includes('acc-ph.png')), '粘贴后没有出现过「正在上传 acc-ph.png」占位');
  assert.equal(await placeholder().count(), 0, '传完了占位还在');

  // 大文件：上传期间等过自动保存，服务端描述里不能有占位
  await dispatch(projectEditor(), 'drop', [big('acc-big.bin')]);
  await placeholder().first().waitFor({ timeout: 5_000 });
  await page.waitForTimeout(2_000);
  const mid = (await getProject(project)).description ?? '';
  assert.ok(!mid.includes('acc-big.bin') && !mid.includes('正在上传'), `上传中占位被存进了描述：${mid}`);
  await placeholder().first().waitFor({ state: 'detached', timeout: 120_000 });
  await projectEditor().locator('[data-file-card]').filter({ hasText: 'acc-big.bin' }).waitFor();
  await until(async () => /\[acc-big\.bin\]\(attachment:\/\/[^)]+\)/.test((await getProject(project)).description ?? ''), '传完后服务端描述里没有这个文件的链接', 8_000);
});

test(acc.case('D-1693', '新建项目弹窗的描述是富文本编辑器：输入「- 条目」成列表，打「@」弹任务候选、选中成提及；创建后项目详情里描述同样是列表和提及标签'), async () => {
  const space = await createSpace();
  const other = await createIssue(space, {});
  await go(page, `#/team/${space.id}/projects`);
  await press(page.getByRole('button', { name: '新建项目' }).first());
  await projectDialog().waitFor();
  const title = accName('proj');
  await projectDialog().getByLabel('名称', { exact: true }).fill(title);
  await projectDesc().click();
  await page.keyboard.type('- 条目一');
  await page.keyboard.press('Enter');
  await page.keyboard.type('条目二 @' + other.title.slice(0, 12));
  const list = page.getByRole('listbox', { name: '提及', exact: true });
  await list.waitFor();
  await press(list.getByRole('option').first());
  assert.equal(await projectDesc().locator('li').count(), 2, '描述里没有变成两条列表项');

  await press(projectCreateButton());
  await page.waitForFunction(() => /#\/team\/[^/]+\/projects\/tpj_/.test(location.hash));
  const projectId = page.url().match(/projects\/(tpj_[^/?#]+)/)[1];
  const got = await getProject({ id: projectId });
  assert.match(got.description ?? '', /^- 条目一\n- 条目二/m, `服务端项目描述不是列表：${got.description}`);
  assert.ok((got.description ?? '').includes(`mention://issue/${other.id}`), '服务端项目描述里没有任务提及');
  await projectEditor().waitFor();
  assert.equal(await projectEditor().locator('li').count(), 2, '项目详情里的描述不是两条列表项');
});

test(acc.case('D-1694', '新建项目弹窗的描述里粘贴文件：光标处先是上传占位，传的时候「创建」按不了，传完变成文件卡片、可以创建；创建后项目描述里有这个文件的链接'), weekly, async () => {
  const space = await createSpace();
  await go(page, `#/team/${space.id}/projects`);
  await press(page.getByRole('button', { name: '新建项目' }).first());
  await projectDialog().waitFor();
  await projectDialog().getByLabel('名称', { exact: true }).fill(accName('proj'));
  await projectDesc().click();
  await page.keyboard.type('acc 带文件');
  await dispatch(projectDesc(), 'paste', [big('acc-proj-big.bin')]);
  await placeholder().first().waitFor({ timeout: 5_000 });
  assert.equal(await projectCreateButton().isDisabled(), true, '上传中「创建」还能点');

  await placeholder().first().waitFor({ state: 'detached', timeout: 120_000 });
  await projectDesc().locator('[data-file-card]').filter({ hasText: 'acc-proj-big.bin' }).waitFor();
  await until(async () => !(await projectCreateButton().isDisabled()), '传完后「创建」仍不可点');
  await press(projectCreateButton());
  await page.waitForFunction(() => /#\/team\/[^/]+\/projects\/tpj_/.test(location.hash));
  const projectId = page.url().match(/projects\/(tpj_[^/?#]+)/)[1];
  const got = await getProject({ id: projectId });
  assert.match(got.description ?? '', /\[acc-proj-big\.bin\]\(attachment:\/\/[^)]+\)/, '服务端项目描述里没有这个文件的链接');
});

test(acc.case('D-1695', '新建任务：往描述里拖入一个文件 → 描述里出现文件卡片，不进待提交附件条；创建后任务附件是嵌入的，任务详情里卡片在描述里、下面的附件列表不再列一遍'), async () => {
  const space = await createSpace();
  await openIssueDialog(space);
  const title = accName('issue');
  await issueDialog().getByLabel('标题', { exact: true }).fill(title);
  await issueDesc().click();
  await page.keyboard.type('acc 拖入文件');
  await dispatch(issueDesc(), 'drop', [txt('acc-drag.txt')]);
  await issueDesc().locator('[data-file-card]').filter({ hasText: 'acc-drag.txt' }).waitFor();
  assert.equal(await draftChip('acc-drag.txt').count(), 0, '描述里拖入的文件不该进待提交附件条');

  await press(issueDialog().getByRole('button', { name: '创建任务', exact: true }));
  const created = await createdIssue(space, title);
  const got = await getIssue(created);
  assert.deepEqual(got.attachments.map((a) => [a.filename, a.embedded]), [['acc-drag.txt', true]], '拖入的文件没有作为嵌入附件绑到新任务');
  assert.match(got.description, /\[acc-drag\.txt\]\(attachment:\/\/[^)]+\)/, '描述里没有文件链接');
  await go(page, `#/team/${space.id}/issues/${created.id}`);
  await page.locator('[data-file-card]').filter({ hasText: 'acc-drag.txt' }).first().waitFor();
  assert.equal(await listed('acc-drag.txt').count(), 0, '描述里有文件卡片，下面的附件列表又列了一遍');
});

test(acc.case('D-1696', '新建任务描述里粘贴大文件：传的时候「创建任务」按不了、旁边写「有文件还没传完…」；传完变文件卡片，才能创建'), weekly, async () => {
  const space = await createSpace();
  await openIssueDialog(space);
  await issueDialog().getByLabel('标题', { exact: true }).fill(accName('issue'));
  await issueDesc().click();
  await dispatch(issueDesc(), 'paste', [big('acc-new-big.bin')]);
  await placeholder().first().waitFor({ timeout: 5_000 });
  const submit = issueDialog().getByRole('button', { name: '创建任务', exact: true });
  assert.equal(await submit.isDisabled(), true, '上传中「创建任务」还能点');
  await issueDialog().getByText('有文件还没传完', { exact: false }).first().waitFor();
  assert.equal(await draftChip('acc-new-big.bin').count(), 0, '描述里粘贴的文件不该进待提交附件条');

  await placeholder().first().waitFor({ state: 'detached', timeout: 120_000 });
  await issueDesc().locator('[data-file-card]').filter({ hasText: 'acc-new-big.bin' }).waitFor();
  await until(async () => !(await submit.isDisabled()), '传完后「创建任务」仍不可点');
});

test(acc.case('D-1697', '从评论创建子任务：来源上下文预览卡和建好后的「上下文快照」里，正文嵌的图在正文原位显示，不再另列一张附件卡片；回形针加的附件照常列出'), async () => {
  const space = await createSpace();
  const shot = await uploadBlob(space, 'acc-ctx.png', 'image/png', PNG);
  const clip = await uploadBlob(space, 'acc-ctx-clip.txt', 'text/plain', Buffer.from('acc-ctx-clip'));
  const source = await createIssue(space, { description: 'acc 背景' });
  const comment = await api('POST', `/team/v1/issues/${source.id}/comments`, {
    body: { content: `acc 带图 ![acc-ctx.png](attachment://${shot})`, inline_attachment_ids: [shot], attachment_ids: [clip] },
  });
  await go(page, `#/team/${space.id}/issues/${source.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
  const entry = page.locator(`[data-comment-id="${comment.id}"]`);
  await entry.hover();
  await entry.getByRole('button', { name: '更多', exact: true }).click(); // radix 菜单用真实点击打开
  await press(page.getByRole('menuitem', { name: '从这条评论创建子任务', exact: true }));
  const dialog = page.getByRole('dialog');
  const summary = dialog.getByText(`来自 ${source.identifier} 的上下文 · 任务描述 + 1 条评论`, { exact: true });
  await summary.waitFor();
  await press(summary);
  const preview = dialog.locator('[data-source-context-preview]');
  await preview.locator('img').first().waitFor();
  assert.equal(await preview.locator('[data-attachment-id]').filter({ hasText: 'acc-ctx.png' }).count(), 0, '预览卡里嵌的图又单列了一张附件卡片');
  await preview.locator('[data-attachment-id]').filter({ hasText: 'acc-ctx-clip.txt' }).waitFor();

  await press(dialog.getByRole('button', { name: '切换到手动填写', exact: true }));
  const title = accName('child');
  await dialog.getByRole('textbox', { name: '标题', exact: true }).fill(title);
  await press(dialog.getByRole('button', { name: '创建任务' }));
  const child = await until(
    async () => (await api('GET', `/team/v1/issues/${source.id}/children`)).issues.find((i) => i.title === title),
    '服务端没有建出子任务',
  );
  await go(page, `#/team/${space.id}/issues/${child.id}`);
  await page.locator('[data-source-context-summary]').waitFor();
  await press(page.locator('[data-source-context-summary]').getByRole('button', { name: /上下文快照/ }));
  const viewer = page.locator('[data-source-context-content]');
  await viewer.locator('img').first().waitFor();
  assert.equal(await viewer.locator('[data-attachment-id]').filter({ hasText: 'acc-ctx.png' }).count(), 0, '快照查看器里嵌的图又单列了一张附件卡片');
  await viewer.locator('[data-attachment-id]').filter({ hasText: 'acc-ctx-clip.txt' }).waitFor();
});

test(acc.case('D-2122', '新建任务填一个已有任务的标题点「创建任务」→ 弹窗不关、没建出第二条，右下角提示「已有同名任务：<编号> <标题>」带「查看」；点「查看」→ 弹窗关掉，打开那条已有任务'), async () => {
  const space = await createSpace();
  const title = accName('同名 D');
  const existing = await createIssue(space, { title });
  await openIssueDialog(space);
  await issueDialog().getByLabel('标题', { exact: true }).fill(title);
  await press(issueDialog().getByRole('button', { name: '创建任务', exact: true }));
  const toast = page.getByRole('status').filter({ hasText: `已有同名任务：${existing.identifier} ${title}` });
  await toast.waitFor({ timeout: 15_000 });
  assert.ok(await issueDialog().isVisible(), '同名被拦下后弹窗关掉了');
  const same = (await api('GET', `/team/v1/spaces/${space.id}/issues?q=${encodeURIComponent(title)}`)).issues;
  assert.equal(same.length, 1, `建出了第二条同名任务：${same.map((i) => i.identifier).join(', ')}`);
  await press(toast.getByRole('button', { name: '查看', exact: true }));
  await until(async () => !(await issueDialog().isVisible()), '点「查看」后弹窗没关');
  await until(async () => page.url().includes(`/issues/${existing.id}`), `点「查看」没打开 ${existing.identifier}`);
});

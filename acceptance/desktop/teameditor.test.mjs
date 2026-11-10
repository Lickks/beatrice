// Team · 体验对齐 Multica 第四轮 · 描述与评论编辑器（桌面）：D-1400 ~ D-1411。
// D-1400 描述常驻编辑器（没有「编辑描述」「完成」，点哪里光标就在哪里）；D-1401 选中文字出浮动工具栏；D-1402 Ctrl+B / Ctrl+I；
// D-1403 输入规则（标题、列表、引用、代码块）；D-1404 粘贴图片就地显示并随描述存下；D-1405 拖进描述的非图片文件列在下方、点开预览；D-1406 勾描述里的待办；
// D-1407 评论框也是所见即所得；D-1408 描述里 @ 选任务；D-1409 描述里打任务编号变提及；D-1410 新建任务弹窗里粘贴图片；
// D-1411 项目描述常驻编辑器、停笔自动保存。D-1412 不写（见用例清单）。
// 粘贴 / 拖放用页面里构造的 ClipboardEvent / DragEvent（带 DataTransfer 里的 File）派发，和系统剪贴板、真拖动走同一段处理。
// 团队空间、任务、项目经控制面对外接口准备，收尾删团队空间。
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
const bubble = (name) => page.getByRole('button', { name, exact: true });

// 1×1 PNG
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** 往 locator 粘贴一张图片（页面里构造 ClipboardEvent） */
const pasteImage = (locator, name) =>
  locator.evaluate(
    (el, { name, base64 }) => {
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], name, { type: 'image/png' }));
      el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
    },
    { name, base64: PNG_BASE64 },
  );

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

test(acc.case('D-1400', '描述常驻编辑器：没有「编辑描述」「完成」；点在第一段中间，字落在点的位置并自动存下'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '前半后半\n\n第二段' });
  await openIssue(space, issue);
  await descEditor().waitFor();
  assert.equal(await page.getByRole('button', { name: '编辑描述', exact: true }).count(), 0, '还有「编辑描述」按钮');
  assert.equal(await page.getByRole('button', { name: '完成', exact: true }).count(), 0, '还有「完成」按钮');

  const first = descEditor().locator('p').first();
  const box = await first.boundingBox();
  const width = await first.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return range.getBoundingClientRect().width;
  });
  await page.mouse.click(box.x + width / 2, box.y + box.height / 2); // 「前半」「后半」之间
  await page.keyboard.type('X');
  await until(async () => (await getIssue(issue)).description.includes('X'), '停笔后服务端描述没有这个字', 6_000);
  assert.equal((await getIssue(issue)).description, '前半X后半\n\n第二段', '字没落在点的位置');
  assert.ok(await descEditor().isVisible(), '自动保存后描述编辑器没了');
});

test(acc.case('D-1401', '选中描述里的文字出浮动工具栏：点「加粗」存成 **…**，再点「标题 2」存成 ## 开头；工具栏上有链接、列表、引用按钮'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: 'acc 选中我' });
  await openIssue(space, issue);
  await focusDescription();
  await page.keyboard.press('Shift+Home');
  await bubble('加粗').waitFor();
  for (const name of ['标题 1', '标题 2', '标题 3', '斜体', '删除线', '代码', '链接', '无序列表', '有序列表', '待办列表', '引用']) {
    assert.ok(await bubble(name).isVisible(), `浮动工具栏上没有「${name}」`);
  }
  await press(bubble('加粗'));
  await until(async () => (await getIssue(issue)).description.includes('**acc 选中我**'), '点加粗后服务端描述不是 **…**', 6_000);
  await press(bubble('标题 2'));
  await until(async () => /^## /.test((await getIssue(issue)).description), '点标题 2 后服务端描述不是 ## 开头', 6_000);
});

test(acc.case('D-1402', '描述里选中文字按 Ctrl+B 加粗、Ctrl+I 斜体，存下来是 ** 和 *'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: 'acc 快捷键' });
  await openIssue(space, issue);
  await focusDescription();
  await page.keyboard.press('Shift+Home');
  await page.keyboard.press('Control+B');
  await page.keyboard.press('Control+I');
  const saved = await until(async () => {
    const d = (await getIssue(issue)).description;
    return d !== 'acc 快捷键' && d;
  }, '按快捷键后服务端描述没变', 6_000);
  assert.ok(saved.includes('acc 快捷键') && saved.includes('**'), `描述不是加粗加斜体：${saved}`);
  assert.equal(await descEditor().locator('strong').count(), 1, '编辑器里没有加粗');
  assert.equal(await descEditor().locator('em').count(), 1, '编辑器里没有斜体');
});

test(acc.case('D-1403', '描述里输入「## 」「- 」「> 」「```」：当场变成标题、列表、引用、代码块，不显示原始符号；存成对应 Markdown'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '' });
  await openIssue(space, issue);
  await focusDescription();
  const enter = () => page.keyboard.press('Enter');
  await page.keyboard.type('## 小标题');
  await enter();
  await page.keyboard.type('- 条目');
  await enter();
  await enter();
  await page.keyboard.type('> 引一句');
  await enter();
  await enter();
  await page.keyboard.type('```');
  await enter();
  await page.keyboard.type('git fetch');
  assert.equal(await descEditor().locator('h2').innerText(), '小标题', '「## 」没变成二级标题');
  assert.equal(await descEditor().locator('li').count(), 1, '「- 」没变成列表');
  assert.equal(await descEditor().locator('blockquote').count(), 1, '「> 」没变成引用');
  assert.equal(await descEditor().locator('pre').innerText(), 'git fetch', '「```」没变成代码块');
  const saved = await until(async () => {
    const d = (await getIssue(issue)).description;
    return d.includes('git fetch') && d;
  }, '服务端描述没有存下', 6_000);
  for (const want of ['## 小标题', '- 条目', '> 引一句', '```\ngit fetch\n```']) assert.ok(saved.includes(want), `服务端描述里没有「${want}」：${saved}`);
});

test(acc.case('D-1404', '描述里粘贴图片：当场显示在光标处，存成 ![名字](attachment://…) 并挂成任务附件；换个页面再回来图片还在'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '看图' });
  await openIssue(space, issue);
  await focusDescription();
  await pasteImage(descEditor(), 'acc-shot.png');
  await descEditor().locator('img').first().waitFor();
  const saved = await until(async () => {
    const got = await getIssue(issue);
    return /!\[acc-shot\.png\]\(attachment:\/\/[^)]+\)/.test(got.description) && got;
  }, '服务端描述里没有图片引用', 8_000);
  assert.ok(saved.attachments.some((a) => a.filename === 'acc-shot.png'), '图片没有挂成任务附件');
  assert.equal(await page.locator('[data-attachment-id]').filter({ hasText: 'acc-shot.png' }).count(), 0, '正文里已有的图片又在下面的附件行重复列了一遍');

  await go(page, `#/team/${space.id}/issues`);
  await openIssue(space, issue);
  await descEditor().locator('img').first().waitFor();
});

test(acc.case('D-1405', '描述里拖进非图片文件：挂成任务附件、列在描述下方，不进正文；点开是应用内预览'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '看文件' });
  await openIssue(space, issue);
  await focusDescription();
  await descEditor().evaluate((el) => {
    const dt = new DataTransfer();
    dt.items.add(new File(['acc 文件内容'], 'acc-note.txt', { type: 'text/plain' }));
    el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  const card = page.locator('[data-attachment-id]').filter({ hasText: 'acc-note.txt' });
  await card.waitFor();
  assert.equal(await descEditor().locator('[data-file-card]').count(), 0, '拖进描述的非图片文件不该嵌进正文');
  await until(async () => (await getIssue(issue)).attachments.some((a) => a.filename === 'acc-note.txt' && !a.embedded), '服务端任务上没有这个普通附件', 8_000);
  assert.doesNotMatch((await getIssue(issue)).description, /attachment:\/\//, '描述里不该有文件链接');
  await press(card.getByText('acc-note.txt').first());
  await page.getByText('acc 文件内容').first().waitFor();
});

test(acc.case('D-1406', '描述里的待办清单：直接点复选框勾上，存成 [x]；再点一次取消，存回 [ ]；不用进什么编辑状态'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '- [ ] acc 一\n- [x] acc 二' });
  await openIssue(space, issue);
  const boxes = descEditor().locator('[data-task-checkbox]');
  await boxes.nth(1).waitFor();
  assert.equal(await boxes.count(), 2, '待办清单没有渲染成两个复选框');
  assert.equal(await boxes.nth(0).isChecked(), false);
  assert.equal(await boxes.nth(1).isChecked(), true);
  await boxes.nth(0).click();
  await until(async () => (await getIssue(issue)).description === '- [x] acc 一\n- [x] acc 二', '勾上第一项后服务端描述不对', 6_000);
  await boxes.nth(0).click();
  await until(async () => (await getIssue(issue)).description === '- [ ] acc 一\n- [x] acc 二', '取消第一项后服务端描述不对', 6_000);
});

test(acc.case('D-1407', '评论框是所见即所得：「- 」成列表、回车续项（不发送）；选中文字出浮动工具栏；发送后评论是列表'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  await openIssue(space, issue);
  await commentEditor().click();
  await page.keyboard.type('- acc 甲');
  await page.keyboard.press('Enter');
  await page.keyboard.type('acc 乙');
  assert.equal(await commentEditor().locator('li').count(), 2, '评论框里回车没有续出第二项');
  assert.equal((await api('GET', `/team/v1/issues/${issue.id}/comments`)).length, 0, '列表里按回车把评论发出去了');
  await page.keyboard.press('Shift+Home');
  await bubble('加粗').waitFor();
  await press(bubble('加粗'));
  await press(page.getByRole('button', { name: '发送', exact: true }));
  const sent = await until(async () => (await api('GET', `/team/v1/issues/${issue.id}/comments`))[0], '评论没发出去');
  assert.ok(sent.content.includes('- acc 甲') && sent.content.includes('**acc 乙**'), `评论内容不是列表加粗：${sent.content}`);
});

test(acc.case('D-1408', '描述里打 @：弹出提及候选（在编辑器下方），选一个任务 → 变成提及标签，存成 mention://issue/…'), async () => {
  const space = await createSpace();
  const other = await createIssue(space, {});
  const issue = await createIssue(space, { description: '见' });
  await openIssue(space, issue);
  await focusDescription();
  await page.keyboard.type(` @${other.title.slice(0, 12)}`);
  const list = page.getByRole('listbox', { name: '提及', exact: true });
  await list.waitFor();
  await press(list.getByRole('option').first());
  await until(async () => (await getIssue(issue)).description.includes(`mention://issue/${other.id}`), '服务端描述里没有任务提及', 6_000);
});

test(acc.case('D-1409', '描述里打完任务编号再敲空格：自动变成任务提及标签，存成 mention://issue/…'), async () => {
  const space = await createSpace();
  const other = await createIssue(space, {});
  const issue = await createIssue(space, { description: '依赖' });
  await openIssue(space, issue);
  await focusDescription();
  await page.keyboard.type(` ${other.identifier} `);
  await until(async () => (await getIssue(issue)).description.includes(`mention://issue/${other.id}`), '编号没有变成任务提及', 6_000);
  assert.ok((await descEditor().innerText()).includes(other.identifier), '编辑器里看不到任务编号');
});

test(acc.case('D-1410', '新建任务弹窗的描述：粘贴图片当场显示，创建后任务描述有图片引用、任务附件里有这张图，详情页里图片还在'), async () => {
  const space = await createSpace();
  await go(page, `#/team/${space.id}/issues`);
  await press(page.getByRole('main').getByRole('button', { name: '新建任务', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建任务' });
  const title = accName('issue');
  await dialog.getByLabel('标题', { exact: true }).fill(title);
  const editor = dialog.getByRole('textbox', { name: '添加描述（支持 Markdown）…', exact: true });
  await editor.click();
  await page.keyboard.type('弹窗里看图 ');
  await pasteImage(editor, 'acc-dialog.png');
  await editor.locator('img').first().waitFor();
  await press(dialog.getByRole('button', { name: '创建任务', exact: true }));
  await dialog.waitFor({ state: 'detached' });
  const [created] = await until(async () => {
    const list = (await api('GET', `/team/v1/spaces/${space.id}/issues?q=${encodeURIComponent(title)}`)).issues;
    return list.length && list;
  }, `任务「${title}」没建出来`);
  const got = await getIssue(created);
  assert.match(got.description, /!\[acc-dialog\.png\]\(attachment:\/\/[^)]+\)/, '任务描述里没有图片引用');
  assert.ok(got.attachments.some((a) => a.filename === 'acc-dialog.png'), '任务附件里没有这张图');
  await openIssue(space, created);
  await descEditor().locator('img').first().waitFor();
});

test(acc.case('D-1411', '项目描述常驻编辑器：没有「编辑 / 保存」按钮；打字停笔后服务端项目描述就是新内容；重新进入项目页内容还在'), async () => {
  const space = await createSpace();
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  const url = `#/team/${space.id}/projects/${project.id}`;
  await go(page, url);
  const editor = page.getByRole('textbox', { name: '写点项目背景、目标、约定……', exact: true });
  await editor.waitFor();
  for (const name of ['编辑', '保存', '取消', '编辑描述']) {
    assert.equal(await page.getByRole('button', { name, exact: true }).count(), 0, `项目描述旁有「${name}」按钮`);
  }
  await editor.click();
  await page.keyboard.type('## 目标');
  await page.keyboard.press('Enter');
  await page.keyboard.type('- acc 项目约定');
  await until(async () => ((await api('GET', `/team/v1/projects/${project.id}`)).description ?? '').includes('- acc 项目约定'), '停笔后服务端项目描述没有存下', 6_000);
  assert.match((await api('GET', `/team/v1/projects/${project.id}`)).description, /^## 目标\n/, '标题没存成 Markdown');

  await go(page, `#/team/${space.id}/issues`);
  await go(page, url);
  await editor.waitFor();
  assert.equal(await editor.locator('h2').innerText(), '目标', '重新进入后项目描述不是原来的样子');
});

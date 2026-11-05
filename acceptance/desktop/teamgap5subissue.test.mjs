// Team · 体验对齐 Multica 第五轮 · 选中文字建子任务、浮条快捷键提示、==高亮==、智能符号（桌面）：D-1584 ~ D-1593。
// D-1584 选中描述文字建子任务；D-1585 标题折叠空白并截 200 字；D-1586 评论框里同样能建；D-1587 新建任务弹窗里没有这个按钮；
// D-1589 浮条按钮提示带快捷键；D-1590 高亮按钮与 Ctrl+Shift+H；D-1591 打 ==字== 成高亮；D-1592 评论只读显示高亮；D-1593 智能符号。
// D-1588 不写（见用例清单）。D-1594 ~ D-1595 未使用。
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
const childrenOf = async (space, issue) => (await api('GET', `/team/v1/spaces/${space.id}/issues?parent_id=${issue.id}`)).issues;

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
const SUB_ISSUE = '用选中内容创建子任务';

/** 点进描述，全选，等浮条出现 */
async function selectAllInDescription() {
  await descEditor().waitFor();
  await descEditor().click();
  await page.keyboard.press('Control+A');
  await bubble('加粗').waitFor();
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

test(acc.case('D-1584', '选中描述里的文字，浮条点「用选中内容创建子任务」：服务端多出一条标题等于选中文字的子任务，选区变成任务提及'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: 'acc 拆出去的活' });
  await openIssue(space, issue);
  await selectAllInDescription();
  await press(bubble(SUB_ISSUE));
  const [child] = await until(async () => {
    const kids = await childrenOf(space, issue);
    return kids.length && kids;
  }, '服务端没有多出子任务');
  assert.equal(child.title, 'acc 拆出去的活');
  assert.equal(child.parent_id, issue.id);
  await until(async () => (await getIssue(issue)).description.includes(`mention://issue/${child.id}`), '服务端描述里没有子任务提及', 6_000);
  assert.ok(!(await getIssue(issue)).description.includes('acc 拆出去的活'), '选中的文字还留在描述里');
  const chip = descEditor().locator('[data-mention="issue"]');
  await chip.waitFor();
  assert.equal((await chip.innerText()).trim(), child.identifier, '提及标签不是子任务编号');
});

test(acc.case('D-1585', '选中跨两段、空白很多、共 300 多字的文字建子任务：标题把空白折成一个空格、只取前 200 字'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: `acc   甲\n\n${'乙'.repeat(300)}` });
  await openIssue(space, issue);
  await selectAllInDescription();
  await press(bubble(SUB_ISSUE));
  const [child] = await until(async () => {
    const kids = await childrenOf(space, issue);
    return kids.length && kids;
  }, '服务端没有多出子任务');
  assert.equal(child.title, `acc 甲 ${'乙'.repeat(200 - 'acc 甲 '.length)}`);
  assert.equal(child.title.length, 200);
});

test(acc.case('D-1586', '评论框里选中文字也能建子任务：子任务挂在当前任务下，评论框里选区变成任务提及，评论还没发出去'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  await openIssue(space, issue);
  await commentEditor().click();
  await page.keyboard.type('acc 评论里拆出的活');
  await page.keyboard.press('Control+A');
  await bubble('加粗').waitFor();
  await press(bubble(SUB_ISSUE));
  const [child] = await until(async () => {
    const kids = await childrenOf(space, issue);
    return kids.length && kids;
  }, '服务端没有多出子任务');
  assert.equal(child.title, 'acc 评论里拆出的活');
  await commentEditor().locator('[data-mention="issue"]').waitFor();
  assert.equal((await api('GET', `/team/v1/issues/${issue.id}/comments`)).length, 0, '评论被发出去了');
});

test(acc.case('D-1587', '新建任务弹窗的描述里选中文字：浮条有「加粗」，没有「用选中内容创建子任务」（任务还没建出来，没有父任务）'), async () => {
  const space = await createSpace();
  await go(page, `#/team/${space.id}/issues`);
  await press(page.getByRole('main').getByRole('button', { name: '新建任务', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建任务' });
  const editor = dialog.getByRole('textbox', { name: '添加描述（支持 Markdown）…', exact: true });
  await editor.click();
  await page.keyboard.type('acc 弹窗里选中');
  await page.keyboard.press('Control+A');
  await bubble('加粗').waitFor();
  assert.equal(await bubble(SUB_ISSUE).count(), 0, '新建任务弹窗里出现了「创建子任务」');
  await page.keyboard.press('Escape');
});

test(acc.case('D-1589', '选中描述文字后悬停浮条按钮：提示里有快捷键（Windows 显示 Ctrl+B、Ctrl+Shift+H）'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: 'acc 悬停提示' });
  await openIssue(space, issue);
  await selectAllInDescription();
  await bubble('加粗').hover();
  await page.getByRole('tooltip').filter({ hasText: 'Ctrl+B' }).first().waitFor();
  await bubble('高亮').hover();
  await page.getByRole('tooltip').filter({ hasText: 'Ctrl+Shift+H' }).first().waitFor();
});

test(acc.case('D-1590', '选中描述文字点「高亮」：编辑器里显示高亮，服务端存成 ==…==；再按 Ctrl+Shift+H 取消，回到普通文字'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: 'acc 要高亮的字' });
  await openIssue(space, issue);
  await selectAllInDescription();
  await press(bubble('高亮'));
  await descEditor().locator('mark').waitFor();
  await until(async () => (await getIssue(issue)).description === '==acc 要高亮的字==', '服务端描述不是 ==…==', 6_000);
  await page.keyboard.press('Control+Shift+H');
  await until(async () => (await getIssue(issue)).description === 'acc 要高亮的字', '按 Ctrl+Shift+H 后服务端描述没回到普通文字', 6_000);
  assert.equal(await descEditor().locator('mark').count(), 0, '编辑器里还有高亮');
});

test(acc.case('D-1591', '描述里直接打 ==字==：打完当场变成高亮（不显示 ==），服务端存成 ==字=='), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '' });
  await openIssue(space, issue);
  await descEditor().waitFor();
  await descEditor().click();
  await page.keyboard.type('前 ==亮== 后');
  await descEditor().locator('mark').waitFor();
  assert.equal(await descEditor().locator('mark').innerText(), '亮');
  assert.ok(!(await descEditor().innerText()).includes('=='), '编辑器里还显示着 ==');
  await until(async () => (await getIssue(issue)).description === '前 ==亮== 后', '服务端描述不是 前 ==亮== 后', 6_000);
});

test(acc.case('D-1592', '评论里的 ==字== 显示成高亮，行内代码里的 ==字== 原样显示'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  await api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content: '看这里 ==acc 高亮== 和 `==acc 代码==`' } });
  await openIssue(space, issue);
  const marks = page.locator('mark');
  await marks.first().waitFor();
  assert.equal(await marks.count(), 1, '高亮数量不对');
  assert.equal(await marks.first().innerText(), 'acc 高亮');
  assert.equal(await page.locator('code', { hasText: '==acc 代码==' }).count(), 1, '代码里的 == 被吃掉了');
});

test(acc.case('D-1593', '描述里打 -> 变成 →、... 变成 …；代码块里打 -> 保持原样'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '' });
  await openIssue(space, issue);
  await descEditor().waitFor();
  await descEditor().click();
  await page.keyboard.type('a -> b ... c');
  await page.keyboard.press('Enter');
  await page.keyboard.type('```');
  await page.keyboard.press('Enter');
  await page.keyboard.type('x -> y');
  const saved = await until(async () => {
    const d = (await getIssue(issue)).description;
    return d.includes('x -> y') && d;
  }, '服务端描述里没有代码块的内容', 6_000);
  assert.ok(saved.includes('a → b … c'), `正文里的符号没换：${saved}`);
  assert.ok(/```[^\n]*\nx -> y\n```/.test(saved), `代码块里的 -> 被换了：${saved}`);
});

test(acc.case('D-2058', '子任务区勾两条 → 批量改状态「进行中」：两条都改了，批量条和勾选都消失。参考 Multica #9449（部分成功保留选中由 batchCommon / issueViews 单测覆盖）'), async () => {
  const space = await createSpace();
  const parent = await createIssue(space, { status: 'todo' });
  const a = await createIssue(space, { status: 'todo', parent_id: parent.id });
  const b = await createIssue(space, { status: 'todo', parent_id: parent.id });
  await openIssue(space, parent);
  for (const c of [a, b]) await press(page.getByRole('checkbox', { name: `选中 ${c.identifier}`, exact: true }));
  const bar = page.getByRole('toolbar', { name: '批量操作', exact: true });
  await bar.getByText('已选 2 条', { exact: true }).waitFor();
  await press(bar.getByRole('button', { name: '状态', exact: true }));
  await press(page.getByRole('option', { name: '进行中', exact: true }));
  await until(async () => (await getIssue(a)).status === 'in_progress' && (await getIssue(b)).status === 'in_progress', '批量改状态后服务端两条没都变成进行中');
  await bar.waitFor({ state: 'detached' });
  assert.equal(await page.getByRole('checkbox', { name: `选中 ${a.identifier}`, exact: true }).isChecked(), false, '批量改完子任务还勾着');
});

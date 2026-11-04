// Team · 补齐 Multica 第四轮 · 评论串与日期（桌面）：D-1480 发评论 / 收到新评论时时间线不整条重画；D-1481 设为结论、重新打开、编辑评论；
// D-1482 整串收起（带预览和回复数，刷新后仍收起）；D-1483 命令面板「收起 / 展开全部评论」；D-1484 评论头部吸顶；D-1485 子任务标题下的「属于父任务」；
// D-1486 8 个常用表情 + 全量选择器；D-1487 悬停表情看是谁点的；D-1488 日期选择器可清空、逾期标红；D-1489 子任务行上的日期点开能改。
// 团队空间、任务、评论经控制面 /team/v1 对外接口准备，收尾删团队空间。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, test, USER } from './desktop.mjs';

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
  return { token: String(r.node_token), userId: String(r.user.id), name: String(r.user.display_name ?? r.user.name ?? r.user.username ?? username) };
}

async function createSpace() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

const createIssue = (space, body = {}) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });
const getIssue = (issue) => api('GET', `/team/v1/issues/${issue.id}`);
const postComment = (issue, content, parent_id) => api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content, parent_id } });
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

const composer = () => page.getByRole('textbox', { name: /^写评论/ });
const card = (c) => page.locator(`[data-comment-id="${c.id}"]`);
const thread = (root) => page.locator(`[data-thread="${root.id}"]`);
const propsOf = () => page.getByRole('region', { name: '属性', exact: true });
const subSection = () => page.getByRole('region', { name: '子任务' });

/** 打开某条评论的「更多」菜单，点其中一项 */
async function commentMenu(c, item) {
  await card(c).hover();
  await press(card(c).getByRole('button', { name: '更多', exact: true }));
  await press(page.getByRole('menuitem', { name: item, exact: true }));
}

/** 日历浮层里点某天（先翻到那个月），翻月次数从当前显示的月份算 */
async function pickDate(iso, monthsAhead = 0) {
  for (let i = 0; i < monthsAhead; i += 1) await press(page.getByRole('button', { name: '下个月', exact: true }));
  await press(page.locator(`[data-date="${iso}"]`));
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

test(acc.case('D-1480', '任务里发评论、或别处来了新评论：新评论立刻出现，已有的评论卡片原样保留，不整条时间线重画'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  const first = await postComment(issue, 'acc-第一条');
  await openIssue(space, issue);
  await seen(card(first), '已有评论没显示');
  // 给已有的评论卡片打个记号：如果时间线被整条重画，这个记号会丢
  await card(first).evaluate((el) => el.setAttribute('data-acc-keep', '1'));

  await composer().fill('acc-我发的这条');
  await press(page.getByRole('button', { name: '发送', exact: true }).last());
  await seen(page.getByText('acc-我发的这条', { exact: true }), '发出去的评论没立刻出现在时间线里');
  assert.equal(await card(first).getAttribute('data-acc-keep'), '1', '发评论后已有的评论卡片被重画了');

  // 别处来的评论（接口直发，等价于数字员工或别人评论）经实时事件进来
  await postComment(issue, 'acc-别处来的这条');
  await seen(page.getByText('acc-别处来的这条', { exact: true }), '别处发的评论没有实时出现');
  assert.equal(await card(first).getAttribute('data-acc-keep'), '1', '收到新评论后已有的评论卡片被重画了');
  const texts = (await getComments(issue)).map((c) => c.content);
  assert.ok(texts.includes('acc-我发的这条') && texts.length === 3, `服务端评论不对：${texts}`);
});

test(acc.case('D-1481', '评论串：把回复设为结论，讨论立刻标「已解决」；重新打开后立刻恢复；编辑评论保存后立刻显示新内容'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  const root = await postComment(issue, 'acc-讨论首条');
  const reply = await postComment(issue, 'acc-这条是结论', root.id);
  await openIssue(space, issue);
  await seen(card(reply), '回复没显示');

  await commentMenu(reply, '设为结论');
  await until(async () => (await thread(root).getAttribute('data-resolved')) !== null, '设为结论后讨论没有立刻标成已解决');
  await until(async () => (await getComments(issue)).find((c) => c.id === root.id)?.conclusion_comment_id === reply.id, '服务端没记下这条结论');

  await commentMenu(root, '重新打开讨论');
  await until(async () => (await thread(root).getAttribute('data-resolved')) === null, '重新打开后讨论还标着已解决');
  await until(async () => !(await getComments(issue)).find((c) => c.id === root.id)?.resolved_at, '服务端讨论还是已解决');

  await commentMenu(root, '编辑');
  const box = card(root).getByRole('textbox', { name: '编辑', exact: true });
  await box.fill('acc-讨论首条（改过）');
  await press(card(root).getByRole('button', { name: '保存', exact: true }));
  await seen(card(root).getByText('acc-讨论首条（改过）'), '保存后评论没显示新内容');
  await until(async () => (await getComments(issue)).find((c) => c.id === root.id)?.content === 'acc-讨论首条（改过）', '服务端评论内容没变');
});

test(acc.case('D-1482', '评论串头部有收起按钮：收起后只剩首条的一行预览和「N 条回复」，刷新页面仍是收起的，再点展开回来'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  const root = await postComment(issue, 'acc-串首条内容');
  const replies = [];
  for (let i = 1; i <= 3; i += 1) replies.push(await postComment(issue, `acc-回复${i}`, root.id));
  await openIssue(space, issue);
  await seen(card(replies[2]), '回复没显示');

  await press(thread(root).locator('[data-thread-fold]').first());
  await until(async () => (await page.locator(`[data-comment-id="${replies[0].id}"]`).count()) === 0, '收起后回复还在');
  assert.match((await thread(root).locator('[data-thread-preview]').innerText()), /acc-串首条内容/, '收起后头部没有首条的预览');
  assert.match((await thread(root).locator('[data-thread-replies]').innerText()), /3 条回复/, '收起后头部没有「3 条回复」');

  await page.reload();
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
  await thread(root).locator('[data-thread-fold]').first().waitFor();
  assert.equal(await page.locator(`[data-comment-id="${replies[0].id}"]`).count(), 0, '刷新后讨论又展开了');

  await press(thread(root).locator('[data-thread-fold]').first());
  await seen(card(replies[2]), '再点一下回复没展开回来');
});

test(acc.case('D-1483', 'Ctrl+K 命令面板在任务详情里有「收起全部评论」「展开全部评论」：一次收起 / 展开所有讨论'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  const roots = [];
  const replies = [];
  for (let i = 1; i <= 2; i += 1) {
    const r = await postComment(issue, `acc-讨论${i}`);
    roots.push(r);
    replies.push(await postComment(issue, `acc-讨论${i}的回复`, r.id));
  }
  await openIssue(space, issue);
  await seen(card(replies[1]), '回复没显示');

  const input = page.getByRole('combobox', { name: '搜索，或输入要做的事…' });
  await page.keyboard.press('Control+K');
  await input.waitFor();
  await press(page.getByRole('option', { name: '收起全部评论', exact: true }));
  await until(async () => (await page.locator(`[data-comment-id="${replies[0].id}"], [data-comment-id="${replies[1].id}"]`).count()) === 0, '收起全部评论后还有回复显示');
  for (const r of roots) await thread(r).locator('[data-thread-replies]').waitFor();

  await page.keyboard.press('Control+K');
  await input.waitFor();
  await press(page.getByRole('option', { name: '展开全部评论', exact: true }));
  await seen(card(replies[0]), '展开全部评论后第一串的回复没回来');
  await seen(card(replies[1]), '展开全部评论后第二串的回复没回来');
});

test(acc.case('D-1484', '一条很长的评论往下滚时，评论头部（作者、操作按钮）吸在滚动区顶部不走'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  const long = Array.from({ length: 80 }, (_, i) => `acc-长评论第 ${i + 1} 行`).join('\n\n');
  const root = await postComment(issue, long);
  await openIssue(space, issue);
  const expand = card(root).getByRole('button', { name: '展开评论', exact: true });
  if (await expand.count()) await press(expand.first());
  const header = card(root).locator('[data-comment-header]').first();
  await header.waitFor();

  const result = await header.evaluate((el) => {
    let scroller = el.parentElement;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    if (!scroller) return { error: '找不到滚动容器' };
    const before = el.getBoundingClientRect().top;
    const box = scroller.getBoundingClientRect();
    // 滚到评论中部：头部本来早就滚出视口了
    scroller.scrollTop += Math.max(el.offsetHeight, 0) + 600;
    const after = el.getBoundingClientRect().top;
    return { before, after, top: box.top, scrolled: scroller.scrollTop };
  });
  assert.ok(!result.error, result.error);
  assert.ok(result.scrolled > 0, '页面没有滚动，用例没造出长评论');
  assert.ok(Math.abs(result.after - result.top) <= 2, `头部没有吸在滚动区顶部：滚动前 ${result.before}，滚动后 ${result.after}，滚动区顶 ${result.top}`);
});

test(acc.case('D-1485', '子任务详情标题下有「属于父任务」一行：父任务编号、标题、子任务完成进度，随子任务完成实时变化，点一下回父任务'), async () => {
  const space = await createSpace();
  const parent = await createIssue(space);
  await createIssue(space, { parent_id: parent.id, status: 'done' });
  const kid = await createIssue(space, { parent_id: parent.id, status: 'todo' });
  await openIssue(space, kid);
  const line = page.locator('[data-parent-line]');
  await seen(line, '子任务详情里没有「属于父任务」一行');
  const text = await line.innerText();
  assert.ok(text.includes('属于父任务') && text.includes(parent.identifier) && text.includes(parent.title), `父任务行内容不对：${text}`);
  await until(async () => (await line.locator('[data-parent-progress]').innerText()) === '1/2', '父任务进度不是 1/2');
  await api('PATCH', `/team/v1/issues/${kid.id}`, { body: { status: 'done' } });
  await until(async () => (await line.locator('[data-parent-progress]').innerText()) === '2/2', '子任务完成后父任务进度没有实时变成 2/2');

  await press(line);
  await until(async () => page.url().endsWith(`/issues/${parent.id}`), '点「属于父任务」没回到父任务');
});

test(acc.case('D-1486', '评论上点「添加表情」：先是 8 个常用表情，「更多表情…」展开全量选择器，能按关键词搜，选中后评论上出现这个表情'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  const c = await postComment(issue, 'acc-要加表情的评论');
  await openIssue(space, issue);
  await card(c).hover();
  await press(card(c).getByRole('button', { name: '添加表情', exact: true }));
  for (const e of ['👍', '👌', '❤️', '✅', '🎉', '😕', '🚀', '👀']) {
    await page.getByRole('button', { name: e, exact: true }).first().waitFor();
  }
  await press(page.getByRole('button', { name: '更多表情…', exact: true }));
  const search = page.getByRole('textbox', { name: '搜索表情', exact: true });
  await search.fill('火箭');
  await press(page.locator('[data-emoji-full]').getByRole('button', { name: '🚀', exact: true }));
  await until(async () => (await getComments(issue)).find((x) => x.id === c.id)?.reactions.some((r) => r.emoji === '🚀'), '服务端评论上没有 🚀 表情');
  await seen(card(c).getByRole('button', { name: /🚀/ }), '评论上没出现 🚀 表情');
  await search.waitFor({ state: 'detached' });
});

test(acc.case('D-1487', '鼠标悬停在评论的表情上：应用内提示列出点这个表情的人的名字'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space);
  const c = await postComment(issue, 'acc-有表情的评论');
  await api('POST', `/team/v1/comments/${c.id}/reactions`, { body: { emoji: '🎉' } });
  await openIssue(space, issue);
  const chip = card(c).getByRole('button', { name: /🎉/ });
  await chip.waitFor();
  assert.equal(await chip.getAttribute('title'), null, '表情上还挂着浏览器自带的 title 提示');
  await chip.hover();
  const tip = page.getByRole('tooltip').filter({ hasText: me.name }).first();
  await seen(tip, '悬停表情没有弹出带点赞人名字的提示', 3_000);
});

test(acc.case('D-1488', '日期选择器：点日期弹出自绘日历，顶上「无日期」一行点一下清空；已过期且没完成的任务截止日期标红，完成后不再红'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { due_date: '2020-01-01', status: 'todo' });
  await openIssue(space, issue);
  const due = () => propsOf().getByRole('button', { name: '截止日期', exact: true });
  await due().waitFor();
  assert.equal(await due().getAttribute('data-overdue'), 'true', '已过期的截止日期没标红');

  // 点顶上「无日期」一行：清空
  await press(due());
  await page.locator('[data-date-picker]').waitFor();
  await press(page.locator('[data-date-empty]'));
  await until(async () => (await getIssue(issue)).due_date === null, '点「无日期」后服务端截止日期没清空');
  await page.locator('[data-date-picker]').waitFor({ state: 'detached' });
  assert.equal(await due().getAttribute('data-overdue'), null, '清空后截止日期还标着红');

  // 重新选：这个月的下个月 15 号，将来的日期不红
  const now = new Date();
  const ym = (offset) => {
    const d = new Date(now.getFullYear(), now.getMonth() + offset, 15);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-15`;
  };
  await press(due());
  await page.locator('[data-date-picker]').waitFor();
  await pickDate(ym(1), 1);
  await until(async () => (await getIssue(issue)).due_date?.startsWith(ym(1)), '选下个月 15 号后服务端日期不对');
  assert.equal(await due().getAttribute('data-overdue'), null, '将来的日期被标红了');

  // 改成上个月 15 号：过期，标红；任务完成后不再红
  await press(due());
  await page.locator('[data-date-picker]').waitFor();
  await press(page.getByRole('button', { name: '上个月', exact: true }));
  await press(page.getByRole('button', { name: '上个月', exact: true }));
  await press(page.locator(`[data-date="${ym(-1)}"]`));
  await until(async () => (await getIssue(issue)).due_date?.startsWith(ym(-1)), '选上个月 15 号后服务端日期不对');
  await until(async () => (await due().getAttribute('data-overdue')) === 'true', '过期的日期没标红');
  await api('PATCH', `/team/v1/issues/${issue.id}`, { body: { status: 'done' } });
  await until(async () => (await due().getAttribute('data-overdue')) === null, '任务完成后截止日期还标着红');
});

test(acc.case('D-1489', '子任务行上的截止日期点一下就弹日历：能换日期、能清空；过期没完成的标红'), async () => {
  const space = await createSpace();
  const parent = await createIssue(space);
  const kid = await createIssue(space, { parent_id: parent.id, status: 'todo', due_date: '2020-01-01' });
  await openIssue(space, parent);
  const row = subSection().locator(`[data-issue-id="${kid.id}"]`);
  await row.waitFor();
  const dateBtn = () => row.getByRole('button', { name: '截止日期', exact: true });
  await dateBtn().waitFor();
  assert.equal(await dateBtn().locator('[data-overdue]').count(), 1, '子任务行上过期的日期没标红');

  await press(dateBtn());
  await press(page.locator('[data-date="2020-01-15"]'));
  await until(async () => (await getIssue(kid)).due_date?.startsWith('2020-01-15'), '在子任务行上换日期后服务端日期没变');
  assert.ok(!page.url().includes(`/issues/${kid.id}`), '点子任务行的日期时打开了子任务详情');

  await press(dateBtn());
  await press(page.locator('[data-date-empty]'));
  await until(async () => (await getIssue(kid)).due_date === null, '在子任务行上点「无日期」后服务端日期没清空');
  await until(async () => (await dateBtn().count()) === 0, '清空后子任务行上还显示着日期');
});

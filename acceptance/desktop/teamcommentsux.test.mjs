// Team · 评论框补齐 Multica（桌面）：D-780 编辑评论用同一个评论框（@、触发预览、回形针加的文件嵌在正文里）；D-781 回复运行中的员工「停止并重新开始」；
// D-782 设置·评论「评论栏固定在底部」；D-783 回复运行中员工的默认方式改成「这一轮结束后开始」；D-784 @项目；
// D-785 任务编号边打边变 chip；D-786 提及与外链的悬停卡片；D-1020 删评论：回复不留痕、有回复的首条留「评论已删除」。
// 团队空间、数字员工、项目、任务、评论经控制面对外接口准备，收尾删掉；改过的本机评论偏好在 finally 里清掉。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, TEAM_MODEL, test, USER, WEEKLY } from './desktop.mjs';

let page;
let me;
const cleanups = [];
const weekly = { skip: !WEEKLY && '每周档' };
const PREFS_KEY = 'beatrice.team.commentComposer.v1';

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

async function createEmployee(space, instructions = '只回复 OK，不做别的。') {
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', instructions },
  });
  cleanups.unshift(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  return emp;
}

const createIssue = (space, body) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });
const postComment = (issue, content) => api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content } });
const commentsOf = (issue) => api('GET', `/team/v1/issues/${issue.id}/comments`);
const runsOf = (issue) => api('GET', `/team/v1/issues/${issue.id}/runs`);
const stopRuns = async (issue) => {
  for (const r of await runsOf(issue)) await api('POST', `/team/v1/runs/${r.id}/cancel`).catch(() => {});
};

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

const composer = () => page.getByRole('textbox', { name: /^写评论/ });

/** 评论框的提及弹层在 mousedown 时就选中并关闭（保住输入框焦点），只发这一个事件。 */
async function pick(option) {
  await option.waitFor();
  await option.dispatchEvent('mousedown', { bubbles: true, button: 0 });
}

/** 本机评论偏好清回默认（吸底、默认织进），刷新让页面重读 */
async function resetPrefs() {
  await page.evaluate((key) => localStorage.removeItem(key), PREFS_KEY);
  await page.reload();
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

test(acc.case('D-780', '编辑评论：同一个评论框，@ 数字员工出触发预览，回形针选的文件嵌成编辑框里的文件卡片，保存后带结构化提及和这个嵌入的附件'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const issue = await createIssue(space, {});
  const original = await postComment(issue, '/note acc 原文');
  try {
    await openIssue(space, issue);
    const card = page.locator(`[data-comment-id="${original.id}"]`);
    await press(card.getByRole('button', { name: '更多', exact: true }));
    await press(page.getByRole('menuitem', { name: '编辑', exact: true }));
    const box = card.getByRole('textbox', { name: '编辑', exact: true });
    await box.waitFor();
    assert.equal((await box.innerText()).trim(), '/note acc 原文', '编辑框里不是原文');

    // 去掉 /note，改成 @ 数字员工：编辑框里同样有 @ 候选，下方出现触发预览
    await box.press('Control+a');
    await box.pressSequentially(`acc 改过 @${emp.name.slice(0, 8)}`);
    await pick(page.getByRole('listbox', { name: '提及' }).getByRole('option', { name: new RegExp(emp.name) }));
    const draft = page.locator(`[data-comment-draft="${space.id}:edit:${issue.id}:${original.id}"]`);
    await draft.getByRole('button', { name: `${emp.name} 发送后开始工作` }).waitFor();
    await draft.locator('input[type="file"]').setInputFiles({ name: 'acc-edit.txt', mimeType: 'text/plain', buffer: Buffer.from('acc') });
    await box.locator('[data-file-card]').filter({ hasText: 'acc-edit.txt' }).waitFor();
    assert.equal(await draft.locator('[data-draft-attachment]').count(), 0, '回形针选的文件不该进待发附件条，应该嵌在编辑框正文里');
    await press(draft.getByRole('button', { name: '保存', exact: true }));

    await draft.waitFor({ state: 'detached' });
    const saved = await until(async () => (await commentsOf(issue)).find((c) => c.id === original.id && c.revision > 1), '编辑没存到服务端');
    assert.ok(saved.content.includes(`(mention://employee/${emp.id})`), `保存的内容没有结构化提及：${saved.content}`);
    assert.deepEqual(saved.attachments.map((a) => [a.filename, a.embedded]), [['acc-edit.txt', true]], '编辑时加的文件没作为嵌入附件挂到评论上');
    assert.match(saved.content, /\[acc-edit\.txt\]\(attachment:\/\/[^)]+\)/, '保存的内容里没有文件链接');
    await card.getByText('acc-edit.txt').first().waitFor();
    assert.equal(await card.locator('[data-attachment-id]').count(), 0, '嵌在正文里的文件又在评论下面的附件区重复列了一遍');
    await until(async () => (await runsOf(issue)).some((r) => r.employee_id === emp.id), '编辑新加的 @ 没有叫醒数字员工', 30_000);
  } finally {
    await stopRuns(issue);
  }
});

test(acc.case('D-781', '回复运行中的员工：勾「停止并重新开始」→ 按钮变「停止并发送」，发送后旧运行停下、按这条评论起新运行'), weekly, async () => {
  const space = await createSpace();
  const emp = await createEmployee(space, '按任务描述做。');
  const issue = await createIssue(space, {
    status: 'todo',
    assignee_type: 'employee',
    assignee_id: emp.id,
    description: '先运行 `sleep 60`，再运行 `sleep 60`，结束后回复 OK。',
  });
  try {
    await openIssue(space, issue);
    await page.getByRole('region', { name: '执行日志' }).locator('[data-run-status="running"]').waitFor({ timeout: 120_000 });
    const [first] = await runsOf(issue);

    await composer().pressSequentially('acc 别做了，只回复 RESTARTED');
    const restart = page.getByRole('checkbox', { name: `停止 ${emp.name} 当前这一轮，按这条重新开始` });
    await restart.waitFor();
    await restart.check();
    assert.equal(await page.getByRole('checkbox', { name: `织进 ${emp.name} 当前这一轮` }).isChecked(), false, '勾了停止重来，织进还勾着');
    await press(page.getByRole('button', { name: '停止并发送', exact: true }));

    const comment = await until(async () => (await commentsOf(issue)).find((c) => c.content.includes('RESTARTED')), '评论没发出去', 30_000);
    const runs = await until(async () => {
      const all = await runsOf(issue);
      return all.find((r) => r.id === first.id)?.status === 'cancelled' && all.some((r) => r.trigger_comment_id === comment.id) && all;
    }, '旧运行没停下，或者没有按这条评论起新运行', 60_000);
    assert.equal(runs.filter((r) => r.trigger_comment_id === comment.id).length, 1, '这条评论起了不止一次运行');
  } finally {
    await stopRuns(issue);
  }
});

test(acc.case('D-782', '设置·评论关掉「评论栏固定在底部」→ 长任务回到页首看不到评论框；打开 → 又吸在底部'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  await postComment(issue, `/note ${Array.from({ length: 60 }, (_, i) => `acc 第 ${i + 1} 行`).join('\n')}`);
  await postComment(issue, `/note ${Array.from({ length: 60 }, (_, i) => `acc 又一行 ${i + 1}`).join('\n\n')}`);
  const draft = () => page.locator(`[data-comment-draft="${space.id}:new:${issue.id}"]`);
  const inView = () =>
    draft().evaluate((el) => {
      const r = el.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= window.innerHeight + 1;
    });
  const toggle = async (on) => {
    await go(page, `#/settings?space=${space.id}&team=comments`);
    const sw = page.getByRole('switch', { name: '评论栏固定在底部', exact: true });
    await sw.waitFor();
    if ((await sw.getAttribute('aria-checked')) !== String(on)) await press(sw);
    await until(async () => (await sw.getAttribute('aria-checked')) === String(on), '开关没切过去');
  };
  try {
    await toggle(false);
    await openIssue(space, issue);
    // 两条长评论默认折叠，展开后时间线够长
    for (const btn of await page.getByRole('button', { name: '展开评论', exact: true }).all()) await press(btn);
    await page.getByRole('textbox', { name: '标题', exact: true }).evaluate((el) => el.scrollIntoView({ block: 'start' }));
    assert.equal(await inView(), false, '关掉吸底后，回到页首仍看得到评论框');

    await toggle(true);
    await openIssue(space, issue);
    for (const btn of await page.getByRole('button', { name: '展开评论', exact: true }).all()) await press(btn);
    await page.getByRole('textbox', { name: '标题', exact: true }).evaluate((el) => el.scrollIntoView({ block: 'start' }));
    assert.equal(await inView(), true, '打开吸底后，回到页首看不到评论框');
  } finally {
    await resetPrefs();
  }
});

test(acc.case('D-783', '设置·评论把「回复正在运行的数字员工时」改成「这一轮结束后开始」→ @运行中的员工时「织进」默认不勾，发出去不插话'), weekly, async () => {
  const space = await createSpace();
  const emp = await createEmployee(space, '按任务描述做。');
  const issue = await createIssue(space, {
    status: 'todo',
    assignee_type: 'employee',
    assignee_id: emp.id,
    description: '先运行 `sleep 60`，再运行 `sleep 60`，结束后回复 OK。',
  });
  try {
    await go(page, `#/settings?space=${space.id}&team=comments`);
    await press(page.getByRole('combobox', { name: '回复正在运行的数字员工时', exact: true }));
    await press(page.getByRole('option', { name: '这一轮结束后开始', exact: true }));
    await page.getByRole('combobox', { name: '回复正在运行的数字员工时', exact: true }).getByText('这一轮结束后开始').waitFor();

    await openIssue(space, issue);
    await page.getByRole('region', { name: '执行日志' }).locator('[data-run-status="running"]').waitFor({ timeout: 120_000 });
    await composer().pressSequentially(`acc 补充 @${emp.name.slice(0, 6)}`);
    await pick(page.getByRole('listbox', { name: '提及' }).getByRole('option', { name: new RegExp(emp.name) }));
    const steer = page.getByRole('checkbox', { name: `织进 ${emp.name} 当前这一轮` });
    await steer.waitFor();
    assert.equal(await steer.isChecked(), false, '偏好是「这一轮结束后开始」，织进却默认勾着');
    await page.getByText(`${emp.name} 这一轮结束后再处理这条`).waitFor();
    await press(page.getByRole('button', { name: '发送', exact: true }).last());

    const comment = await until(async () => (await commentsOf(issue)).find((c) => c.content.includes('acc 补充')), '评论没发出去', 30_000);
    const runs = await until(async () => {
      const all = await runsOf(issue);
      return all.some((r) => r.trigger_comment_id === comment.id) && all;
    }, '这条评论没有排一次新运行', 30_000);
    assert.ok(runs.every((r) => !(r.supplements ?? []).some((s) => s.comment_id === comment.id)), '不该织进当前这一轮');
  } finally {
    await stopRuns(issue);
    await resetPrefs();
  }
});

test(acc.case('D-784', '@项目：候选里有项目，选中是项目 chip；发出后点 chip 进项目详情，不叫醒任何数字员工'), async () => {
  const space = await createSpace();
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  const issue = await createIssue(space, {});
  await openIssue(space, issue);

  await composer().pressSequentially(`acc 见 @${project.title.slice(0, 10)}`);
  const option = page.getByRole('listbox', { name: '提及' }).getByRole('option', { name: new RegExp(project.title) });
  await option.waitFor();
  assert.ok((await option.innerText()).includes('项目'), '候选里这一项没标「项目」');
  await pick(option);
  await composer().locator('[data-mention="project"]').getByText(project.title).waitFor();
  assert.equal(await page.locator('[data-trigger-preview]').count(), 0, '@项目不该出现「发送后开始工作」');
  await press(page.getByRole('button', { name: '发送', exact: true }).last());

  const sent = await until(async () => (await commentsOf(issue)).find((c) => c.content.includes('acc 见')), '评论没发出去');
  assert.ok(sent.content.includes(`[${project.title}](mention://project/${project.id})`), `发出的不是项目提及：${sent.content}`);
  assert.deepEqual(await runsOf(issue), [], '@项目不该触发运行');
  await press(page.locator(`[data-comment-content="${sent.id}"] [data-mention="project"]`));
  await until(async () => (await page.evaluate(() => location.hash)).endsWith(`/projects/${project.id}`), '点项目 chip 没进项目详情');
});

test(acc.case('D-785', '评论框里打完另一个任务的编号再敲空格 → 不用发送就变成任务 chip，显示那个任务的标题'), async () => {
  const space = await createSpace();
  const other = await createIssue(space, { title: accName('被提到') });
  const issue = await createIssue(space, {});
  await openIssue(space, issue);

  await composer().pressSequentially(`acc 参考 ${other.identifier} `);
  const chip = composer().locator('[data-mention="issue"]');
  await chip.waitFor();
  await chip.getByText(other.title).waitFor();
  await press(page.getByRole('button', { name: '发送', exact: true }).last());
  const sent = await until(async () => (await commentsOf(issue)).find((c) => c.content.includes('acc 参考')), '评论没发出去');
  assert.ok(sent.content.includes(`(mention://issue/${other.id})`), `编号没变成任务提及：${sent.content}`);
});

test(acc.case('D-786', '悬停卡片：评论里的任务、项目、数字员工提及和外链停一下弹出卡片'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj'), description: 'acc 项目说明' } });
  const other = await createIssue(space, { title: accName('被提到'), priority: 'high', assignee_type: 'employee', assignee_id: emp.id, status: 'backlog' });
  const issue = await createIssue(space, {});
  const url = 'https://example.com/acc-hover';
  const comment = await postComment(
    issue,
    `/note [${other.identifier}](mention://issue/${other.id}) [${project.title}](mention://project/${project.id}) [@${emp.name}](mention://employee/${emp.id}) [链接](${url})`,
  );
  await openIssue(space, issue);
  const body = page.locator(`[data-comment-content="${comment.id}"]`);
  const hoverCard = async (target, kind) => {
    await page.mouse.move(0, 0);
    await target.hover();
    const card = page.locator(`[data-hover-card="${kind}"]`);
    await card.waitFor({ timeout: 5_000 });
    return card;
  };

  let card = await hoverCard(body.locator('[data-mention="issue"]'), 'issue');
  await card.getByText(other.title).waitFor();
  await card.getByText(emp.name).waitFor();
  await card.getByText('高').waitFor();
  card = await hoverCard(body.locator('[data-mention="project"]'), 'project');
  await card.getByText('acc 项目说明').waitFor();
  card = await hoverCard(body.locator('[data-mention="employee"]'), 'employee');
  await card.getByText(emp.name).waitFor();
  card = await hoverCard(body.getByRole('link', { name: '链接' }), 'link');
  await card.getByText(url).waitFor();
  await card.getByRole('button', { name: '复制链接', exact: true }).waitFor();
  await card.getByRole('button', { name: '在浏览器中打开', exact: true }).waitFor();
  await page.mouse.move(0, 0);
});

test(acc.case('D-1020', '删评论：被删的回复不留痕（后面的回复照常显示），有回复的首条留「评论已删除」占位'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  const reply = (content, parent) => api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content, parent_id: parent.id } });
  const root = await postComment(issue, 'acc 首条');
  const a = await reply('acc 回复甲', root);
  await reply('acc 回复乙', a); // 乙回复甲：删甲时甲有回复，服务端留墓碑
  const c = await reply('acc 回复丙', root);
  await api('DELETE', `/team/v1/comments/${a.id}`);
  await api('DELETE', `/team/v1/comments/${c.id}`);

  await openIssue(space, issue);
  await page.getByText('acc 回复乙', { exact: true }).waitFor();
  assert.equal(await page.locator(`[data-comment-id="${a.id}"]`).count(), 0, '被删（留墓碑）的回复甲还在画');
  assert.equal(await page.getByText('acc 回复丙').count(), 0, '被删的回复丙还在');
  assert.equal(await page.locator('[data-deleted]').count(), 0, '回复被删后页面上不该有「评论已删除」占位');

  // 删首条（还有乙）：首条留占位，乙照常
  await api('DELETE', `/team/v1/comments/${root.id}`);
  await page.reload();
  await page.locator(`[data-comment-id="${root.id}"][data-deleted]`).waitFor();
  await page.getByText('acc 回复乙', { exact: true }).waitFor();
  assert.equal(await page.locator('[data-deleted]').count(), 1, '页面上应只有首条这一个「评论已删除」占位');
});

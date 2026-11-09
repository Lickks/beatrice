// Team · 任务详情（桌面）：D-272 运行失败上浮（标题下红条只写中文原因、执行日志展开、执行记录只一个错误块、失败运行不算产物）；
// D-273 执行记录弹窗（状态胶囊、事件数、团队工具人话、只看工具）；D-274 长标题 / 多标签 / 长评论 / 评论框吸底；D-1807 数字员工评论头部的运行日志入口；
// D-275 @ 紧跟中文标点也弹候选、空 @ 列出最近看过的任务；D-2261 最近 @ 过的人排最前；D-2262 空 @ 列出最近打开的项目；D-294 标签增删记进动态；D-295 运行报错评论标成「运行报错」可重试；
// D-1547 现建标签回车就建、连按只建一个；D-397 同样的运行报错只留一条、标 ×N，原文收在「查看日志」里；D-2050 失败卡片的全新会话重试；
// D-2120 执行日志和运行记录默认按 token 统计。
// 团队空间、数字员工、项目、任务、评论经控制面对外接口准备，收尾删掉。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, TEAM_MODEL, test, USER, WEEKLY } from './desktop.mjs';

let page;
let me;
const cleanups = [];
const weekly = { skip: !WEEKLY && '每周档' };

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
const runsOf = (issue) => api('GET', `/team/v1/issues/${issue.id}/runs`);

async function until(pred, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(500);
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

/** 等这个任务上的运行结束，返回最近一次 */
async function finishedRun(issue, timeoutMs = 300_000) {
  return until(async () => {
    const [latest] = [...(await runsOf(issue))].sort((a, b) => b.created_at.localeCompare(a.created_at));
    return latest && ['completed', 'failed', 'cancelled'].includes(latest.status) && latest;
  }, '运行没有结束', timeoutMs);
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

test(acc.case('D-272', '运行失败上浮：标题下红条、执行日志默认展开、执行记录只一个错误块、失败运行不算产物'), weekly, async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await api('POST', `/team/v1/projects/${project.id}/resources`, {
    body: { kind: 'awb', ref: { source: 'git', git_url: 'https://acc-unreachable.invalid/acc/broken.git' } },
  });
  const issue = await createIssue(space, { status: 'todo', project_id: project.id, assignee_type: 'employee', assignee_id: emp.id });
  const run = await finishedRun(issue);
  assert.equal(run.status, 'failed', `仓库拉不下来，运行却是 ${run.status}`);
  await openIssue(space, issue);

  const banner = page.locator(`[data-failed-run="${run.id}"]`);
  await banner.getByText(`${emp.name} 运行失败：工作环境准备失败`).waitFor();
  const code = run.failure_reason.replace(/^agent_error\./, '');
  assert.ok(!(await banner.innerText()).includes(code), `红条里还露着内部原因码 ${code}`);
  assert.equal(await banner.locator(`[title*="${code}"]`).count(), 0, `红条悬停提示里还露着内部原因码 ${code}`);
  const log = page.getByRole('region', { name: '执行日志' });
  await log.locator(`[data-run-id="${run.id}"][data-run-status="failed"]`).waitFor();
  assert.equal(await page.getByRole('region', { name: '产物' }).count(), 0, '失败的运行被列成了产物');

  await press(banner.getByRole('button', { name: '查看记录', exact: true }));
  const dialog = page.getByRole('dialog', { name: new RegExp(`${emp.name} · 执行记录`) });
  await dialog.locator('[data-status="failed"]').waitFor();
  assert.equal(await dialog.getByRole('alert').count(), 1, '执行记录里应只有一个错误块');
  await dialog.getByRole('alert').getByRole('button', { name: '重试', exact: true }).waitFor();
  assert.equal(await dialog.getByText('还没有记录').count(), 0, '错误块下面又写了「还没有记录」');
  if (run.error) {
    const shown = await dialog.getByText(run.error.trim().split('\n')[0], { exact: false }).count();
    assert.equal(shown, 1, '同一段报错在执行记录里出现了不止一次');
  }
  await press(dialog.getByRole('button', { name: '关闭', exact: true }));
});

test(acc.case('D-273', '执行记录：状态胶囊、事件数，团队工具显示成人话，可只看工具'), weekly, async () => {
  const space = await createSpace();
  const emp = await createEmployee(space, '按任务描述做，做完回复 OK。');
  const issue = await createIssue(space, {
    status: 'todo',
    assignee_type: 'employee',
    assignee_id: emp.id,
    // 最后交给人验收：任务还停在待办会自动排一次「下一步检查」运行，这次运行就被收进历史里了
    description: '先用团队工具查看这个任务（issue_get），然后在任务下回复 OK，最后把任务状态改成 in_review。不做别的。',
  });
  const run = await finishedRun(issue);
  assert.equal(run.status, 'completed', `运行没成功：${run.failure_reason} ${run.error ?? ''}`);
  await openIssue(space, issue);

  const log = page.getByRole('region', { name: '执行日志' });
  await press(log.locator(`[data-run-id="${run.id}"]`).getByRole('button', { name: '查看记录', exact: true }));
  const dialog = page.getByRole('dialog', { name: new RegExp(`${emp.name} · 执行记录`) });
  await dialog.locator('[data-status="completed"]').getByText('已完成').waitFor();
  await dialog.getByText(/\d+ 个事件/).waitFor();
  await dialog.locator('[data-type="tool"]').getByText(/团队 · 查看任务/).first().waitFor();
  assert.equal(await dialog.getByText('mcp__beatrice_team__call_tool').count(), 0, '工具行还在显示原始工具名');

  await press(dialog.getByRole('button', { name: '筛选', exact: true }));
  await press(page.getByRole('menuitem', { name: '只看工具', exact: true }));
  // 切筛选时列表先清空再重排，等它排出来再看
  let shown = [];
  const onlyTools = async () => {
    shown = await dialog.locator('[data-seq]').evaluateAll((rows) => rows.map((r) => r.getAttribute('data-type')));
    return shown.length > 0 && shown.every((t) => t === 'tool');
  };
  await until(onlyTools, `只看工具后还有别的事件：${shown.join(',')}`).catch(() => assert.fail(`只看工具后还有别的事件：${shown.join(',')}`));
  await press(dialog.getByRole('button', { name: '关闭', exact: true }));
});

test(acc.case('D-2120', '执行日志和运行记录默认按 token 统计：头部「1 次运行 · token」、行上是 token，运行记录合计第一项是 Token'), weekly, async () => {
  const space = await createSpace();
  const emp = await createEmployee(space, '在任务下回复 OK，然后把任务状态改成 in_review。不做别的。');
  const issue = await createIssue(space, { status: 'todo', assignee_type: 'employee', assignee_id: emp.id });
  const run = await finishedRun(issue);
  assert.equal(run.status, 'completed', `运行没成功：${run.failure_reason} ${run.error ?? ''}`);
  await openIssue(space, issue);

  const tokens = /\d+(\.\d)?[kMB]?/;
  const log = page.getByRole('region', { name: '执行日志' });
  const total = log.locator('[data-runs-total]');
  await total.waitFor();
  assert.match((await total.innerText()).trim(), new RegExp(`^\\d+ 次运行 · ${tokens.source}$`));
  const row = log.locator(`[data-run-id="${run.id}"] [data-run-state]`);
  assert.match((await row.innerText()).trim(), new RegExp(`^${tokens.source}$`), '运行那一行右侧不是 token 数');

  await press(total);
  const dialog = page.getByRole('dialog', { name: '运行记录' });
  await dialog.locator('[data-run-stats] [data-stat]').first().waitFor();
  assert.equal(await dialog.locator('[data-run-stats] [data-stat]').first().getAttribute('data-stat'), 'tokens', '合计第一项不是 Token');
  await dialog.getByText('每根柱是一次运行的 token，点开看执行记录', { exact: true }).waitFor();
  await press(dialog.getByRole('button', { name: '关闭', exact: true }));
});

test(acc.case('D-274', '长标题自动换行、多标签不压到别的属性、长评论默认折叠、评论框吸底'), async () => {
  const space = await createSpace();
  const labels = [];
  for (let i = 0; i < 12; i++) {
    labels.push(await api('POST', `/team/v1/spaces/${space.id}/labels`, { body: { name: accName(`label${i}`), color: '#3b82f6' } }));
  }
  const title = `acc-长标题 ${'这是一个很长很长的任务标题，用来检查详情页标题能不能整段换行显示。'.repeat(6)}`;
  const issue = await createIssue(space, { title, due_date: '2026-12-31', label_ids: labels.map((l) => l.id) });
  const body = Array.from({ length: 40 }, (_, i) => `acc 长评论第 ${i + 1} 行`).join('\n');
  const long = await api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content: `/note ${body}` } });
  await openIssue(space, issue);

  const titleBox = page.getByRole('textbox', { name: '标题', exact: true });
  const fits = await titleBox.evaluate((el) => ({ full: el.scrollHeight <= el.clientHeight + 1, tall: el.clientHeight > 50 }));
  assert.ok(fits.full && fits.tall, `标题没有整段换行显示：${JSON.stringify(fits)}`);

  const props = page.getByRole('region', { name: '属性' });
  const labelBox = await props.getByRole('button', { name: '标签', exact: true }).boundingBox();
  const dueBox = await props.getByText('截止日期', { exact: true }).boundingBox();
  assert.ok(labelBox && dueBox && labelBox.y >= dueBox.y + dueBox.height - 1, '标签往上溢出，压到了截止日期那一行');

  assert.equal(await page.locator(`[data-comment-content="${long.id}"]`).count(), 0, '长评论没有默认折叠');
  await page.locator(`[data-comment-preview="${long.id}"]`).getByText(/acc 长评论第 1 行/).waitFor();
  assert.equal(await page.locator(`[data-comment-id="${long.id}"]`).getByRole('button', { name: '展开评论', exact: true }).count(), 0, '作者左边不该再有展开箭头');
  await press(page.locator(`[data-comment-id="${long.id}"]`).getByRole('button', { name: /展开全文/ }));
  await page.locator(`[data-comment-content="${long.id}"]`).getByText('acc 长评论第 40 行').waitFor();
  await press(page.locator(`[data-comment-collapse="${long.id}"]`));
  await page.locator(`[data-comment-preview="${long.id}"]`).waitFor();
  await press(page.locator(`[data-comment-id="${long.id}"]`).getByRole('button', { name: /展开全文/ }));
  await page.locator(`[data-comment-content="${long.id}"]`).getByText('acc 长评论第 40 行').waitFor();

  // 时间线很长时，回到页首也看得到评论框
  await titleBox.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  const draft = page.locator(`[data-comment-draft="${space.id}:new:${issue.id}"]`);
  const visible = await draft.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= window.innerHeight + 1;
  });
  assert.ok(visible, '评论框没有吸在底部');
});

test(acc.case('D-275', '@ 紧跟中文标点也弹候选；空 @ 列出最近看过的任务'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const other = await createIssue(space, { title: accName('看过的任务') });
  const issue = await createIssue(space, {});
  await openIssue(space, other);
  await openIssue(space, issue);

  await composer().pressSequentially('总结差异，@');
  const list = page.getByRole('listbox', { name: '提及' });
  await list.getByRole('option', { name: new RegExp(other.identifier) }).waitFor();
  await composer().pressSequentially(emp.name.slice(0, 8));
  await pick(list.getByRole('option', { name: new RegExp(emp.name) }));
  await composer().locator('[data-mention="employee"]').getByText(`@${emp.name}`).waitFor();
  assert.ok((await composer().innerText()).startsWith('总结差异，@'), '提及没插在中文标点后面');
});

test(acc.case('D-2261', '空 @：最近 @ 过的数字员工排在第一个'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const issue = await createIssue(space, {});
  await openIssue(space, issue);

  const list = page.getByRole('listbox', { name: '提及' });
  const first = list.getByRole('option').first();
  await composer().pressSequentially('@');
  await first.waitFor();
  assert.ok(!(await first.innerText()).includes(emp.name), '还没 @ 过，数字员工就排在第一个');
  await composer().pressSequentially(emp.name.slice(0, 8));
  await pick(list.getByRole('option', { name: new RegExp(emp.name) }));
  await composer().locator('[data-mention="employee"]').waitFor();

  await composer().pressSequentially(' @');
  await first.waitFor();
  assert.ok((await first.innerText()).includes(emp.name), '刚 @ 过的数字员工没排在第一个');
});

test(acc.case('D-2262', '空 @：「最近」一组列出最近打开的项目，排在人后面，选中是项目 chip'), async () => {
  const space = await createSpace();
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  const issue = await createIssue(space, {});
  await go(page, `#/team/${space.id}/projects/${project.id}`);
  await page.getByText(project.title).first().waitFor();
  await openIssue(space, issue);

  await composer().pressSequentially('@');
  const list = page.getByRole('listbox', { name: '提及' });
  const option = list.getByRole('option', { name: new RegExp(project.title) });
  await option.waitFor();
  assert.ok((await option.innerText()).includes('项目'), '这一项没标「项目」');
  await list.getByText('最近', { exact: true }).waitFor();
  const names = await list.getByRole('option').allInnerTexts();
  const at = names.findIndex((n) => n.includes(project.title));
  assert.ok(at > 0 && names.slice(0, at).some((n) => n.includes('成员')), `项目没排在人后面：${names.join(' | ')}`);
  await pick(option);
  await composer().locator('[data-mention="project"]').getByText(project.title).waitFor();
});

test(acc.case('D-284', '动态折叠：两条评论之间的一段动态折成「N 条动态」，同一人短时间改同一字段合并成一行 ×N，改回原值的留一行灰字'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { status: 'todo' });
  await api('PATCH', `/team/v1/issues/${issue.id}`, { body: { priority: 'urgent' } });
  await api('PATCH', `/team/v1/issues/${issue.id}`, { body: { due_date: '2030-01-01' } });
  await api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content: '/note acc-分隔评论' } });
  await api('PATCH', `/team/v1/issues/${issue.id}`, { body: { status: 'in_progress' } });
  await api('PATCH', `/team/v1/issues/${issue.id}`, { body: { status: 'in_review' } });
  await api('PATCH', `/team/v1/issues/${issue.id}`, { body: { priority: 'low' } });
  await api('PATCH', `/team/v1/issues/${issue.id}`, { body: { priority: 'urgent' } });
  await openIssue(space, issue);

  // 评论前那段（建任务、改优先级、改截止日期）折成一行
  const folded = page.getByRole('button', { name: /^\d+ 条动态$/ }).first();
  await folded.waitFor();
  assert.equal(await folded.getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('[data-activity="created"]').count(), 0, '评论前的动态没有折起来');
  // 最后一段默认展开：两次改状态合成一行 ×2，优先级改回原值的留一行灰字「改为「低」后又改回「紧急」」×2
  const status = page.locator('[data-activity="status_changed"]');
  await status.getByText('把状态从「待办」改为「待验收」').waitFor();
  assert.equal(await status.count(), 1, '两次改状态没有合并成一行');
  assert.ok((await status.innerText()).includes('×2'), '合并的那一行没写 ×2');
  const reverted = page.locator('[data-activity="priority_changed"][data-reverted]');
  await seen(reverted.getByText('把优先级改为「低」后又改回「紧急」'), '改回原值的优先级没有留一行');
  assert.equal(await reverted.count(), 1, '改回原值的优先级不是一行');
  assert.ok((await reverted.innerText()).includes('×2'), '改回原值那一行没写 ×2');
  const color = (l) => l.evaluate((el) => getComputedStyle(el).color);
  assert.notEqual(await color(reverted), await color(status), '改回原值那一行不是灰字（和普通动态同色）');

  await press(folded);
  await page.locator('[data-activity="created"]').waitFor();
  assert.equal(await page.locator('[data-activity="priority_changed"]:not([data-reverted])').count(), 1, '展开后应只有评论前那次改优先级');
});

test(acc.case('D-285', '评论框和回复框 @ 数字员工：显示「<名字> 发送后开始工作」，点开列出名单和原因；提及候选标明是数字员工'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const issue = await createIssue(space, {});
  const root = await api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content: '/note acc-讨论' } });
  await openIssue(space, issue);

  await composer().pressSequentially(`@${emp.name.slice(0, 8)}`);
  const option = page.getByRole('listbox', { name: '提及' }).getByRole('option', { name: new RegExp(emp.name) });
  await option.waitFor();
  assert.ok((await option.innerText()).includes('数字员工'), '提及候选没标出是数字员工');
  await pick(option);
  const bottom = page.locator(`[data-comment-draft="${space.id}:new:${issue.id}"]`);
  const chip = bottom.getByRole('button', { name: `${emp.name} 发送后开始工作` });
  await chip.waitFor();
  await press(chip);
  const pop = page.getByRole('dialog', { name: '发送后开始工作' });
  await pop.getByText(emp.name, { exact: true }).waitFor();
  await pop.getByText('被 @', { exact: true }).waitFor();
  await page.keyboard.press('Escape');

  const thread = page.locator(`[data-thread="${root.id}"]`);
  await press(thread.getByRole('button', { name: '回复…', exact: true }));
  const reply = thread.getByRole('textbox', { name: '回复…' });
  await reply.pressSequentially(`@${emp.name.slice(0, 8)}`);
  await pick(page.getByRole('listbox', { name: '提及' }).getByRole('option', { name: new RegExp(emp.name) }));
  await thread.getByRole('button', { name: `${emp.name} 发送后开始工作` }).waitFor();
});

test(acc.case('D-286', '执行日志：只直接列最近 3 次运行，更早的收在「打开时间线 · 还有 N 次」，点开是「运行记录」弹窗'), weekly, async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const issue = await createIssue(space, { status: 'todo', assignee_type: 'employee', assignee_id: emp.id });
  // 派活起一次运行，之后每次「停掉 → 重试」多出一次，凑够 4 次
  const first = await until(async () => (await runsOf(issue))[0], '派活后没有运行', 60_000);
  let latest = first;
  for (let n = 1; n <= 4; n += 1) {
    await api('POST', `/team/v1/runs/${latest.id}/cancel`);
    await until(async () => (await runsOf(issue)).find((r) => r.id === latest.id && r.status === 'cancelled'), `第 ${n} 次运行没停下`, 60_000);
    if (n === 4) break;
    const seen = new Set((await runsOf(issue)).map((r) => r.id));
    await api('POST', `/team/v1/runs/${latest.id}/retry`);
    latest = await until(async () => (await runsOf(issue)).find((r) => !seen.has(r.id)), `第 ${n} 次重试没有新运行`, 60_000);
  }
  const runs = [...(await runsOf(issue))].sort((a, b) => a.created_at.localeCompare(b.created_at));
  assert.equal(runs.length, 4, `应有 4 次运行，实际 ${runs.length}`);
  await openIssue(space, issue);

  const log = page.getByRole('region', { name: '执行日志' });
  for (const r of runs.slice(1)) await log.locator(`[data-run-id="${r.id}"]`).getByRole('button', { name: '查看记录', exact: true }).waitFor();
  assert.equal(await log.locator(`[data-run-id="${runs[0].id}"]`).count(), 0, '更早的运行没有收起来');
  await press(log.getByRole('button', { name: '打开时间线 · 还有 1 次', exact: true }));
  const dialog = page.getByRole('dialog', { name: '运行记录', exact: true });
  await dialog.locator(`[data-timeline-run="${runs[0].id}"]`).waitFor();
  assert.equal(await dialog.locator('[data-timeline-run]').count(), 4, '运行记录里应列出全部 4 次运行');
});

test(acc.case('D-294', '标签增删记进动态：同一人连着加一个、去一个合成一行'), async () => {
  const space = await createSpace();
  const label = (n) => api('POST', `/team/v1/spaces/${space.id}/labels`, { body: { name: accName(n), color: '#3b82f6' } });
  const a = await label('labela');
  const b = await label('labelb');
  const issue = await createIssue(space, { label_ids: [a.id] });
  await openIssue(space, issue);

  const props = page.getByRole('region', { name: '属性' });
  await press(props.getByRole('button', { name: '标签', exact: true }));
  const list = page.getByRole('listbox', { name: '标签' });
  await press(list.getByRole('option', { name: b.name }));
  await list.getByRole('option', { name: b.name, selected: true }).waitFor();
  await press(list.getByRole('option', { name: a.name }));
  await list.getByRole('option', { name: a.name, selected: false }).waitFor();
  await page.keyboard.press('Escape');

  await page
    .locator('[data-activity="labels_changed"]')
    .getByText(`添加了标签 ${b.name}，移除了标签 ${a.name}`)
    .waitFor();
  const changes = await until(async () => {
    const { entries } = await api('GET', `/team/v1/issues/${issue.id}/timeline`);
    const rows = entries.filter((e) => e.action === 'labels_changed');
    return rows.length === 2 && rows;
  }, '服务端没有记下两条标签动态');
  assert.deepEqual(changes[0].details.names, { [a.id]: a.name, [b.id]: b.name }, '标签动态没带当时的标签名');
});


test(acc.case('D-1547', '现建标签：搜索框里输入没有的名字按回车就建好并勾上；连按回车只建一个'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  await openIssue(space, issue);
  const name = accName('newlabel');

  const props = page.getByRole('region', { name: '属性' });
  await press(props.getByRole('button', { name: '标签', exact: true }));
  const search = page.getByPlaceholder('搜索…').last();
  await search.fill(name);
  await search.press('Enter');
  await search.press('Enter');
  const list = page.getByRole('listbox', { name: '标签' });
  await list.getByRole('option', { name, selected: true }).waitFor();
  await page.keyboard.press('Escape');

  const labels = await api('GET', `/team/v1/spaces/${space.id}/labels`);
  assert.equal(labels.filter((l) => l.name === name).length, 1, '连按回车建了不止一个标签');
  const got = await api('GET', `/team/v1/issues/${issue.id}`);
  assert.deepEqual(got.labels.map((l) => l.name), [name]);
  assert.equal(await page.getByText(/已存在|conflict/i).count(), 0, '连按回车弹出了不该有的错误提示');
});

test(acc.case('D-295', '运行失败留下的报错评论标成「运行报错」，可以重试这次运行'), weekly, async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await api('POST', `/team/v1/projects/${project.id}/resources`, {
    body: { kind: 'awb', ref: { source: 'git', git_url: 'https://acc-unreachable.invalid/acc/broken.git' } },
  });
  const issue = await createIssue(space, { status: 'todo', project_id: project.id, assignee_type: 'employee', assignee_id: emp.id });
  const run = await finishedRun(issue);
  assert.equal(run.status, 'failed', `仓库拉不下来，运行却是 ${run.status}`);
  await openIssue(space, issue);

  const tag = page.locator('[data-system-comment]').first();
  await tag.waitFor();
  assert.equal((await tag.innerText()).trim(), '运行报错');
  const card = page.locator('[data-comment-id]').filter({ has: page.locator('[data-system-comment]') }).first();
  assert.ok((await card.innerText()).includes(emp.name), '报错评论不在数字员工名下');
  await press(card.getByRole('button', { name: '重试这次运行', exact: true }));
  await until(async () => (await runsOf(issue)).some((r) => r.id !== run.id), '点了重试没有新运行', 60_000);
});

test(acc.case('D-397', '同一个运行报错重试几次只留一条、标 ×N，报错原文收在「查看日志」里'), weekly, async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await api('POST', `/team/v1/projects/${project.id}/resources`, {
    body: { kind: 'awb', ref: { source: 'git', git_url: 'https://acc-unreachable.invalid/acc/broken.git' } },
  });
  const issue = await createIssue(space, { status: 'todo', project_id: project.id, assignee_type: 'employee', assignee_id: emp.id });
  const run = await finishedRun(issue);
  assert.equal(run.status, 'failed', `仓库拉不下来，运行却是 ${run.status}`);
  await api('POST', `/team/v1/runs/${run.id}/retry`);
  const again = await until(async () => {
    const rerun = (await runsOf(issue)).find((r) => r.rerun_of_run_id === run.id);
    return rerun && ['completed', 'failed', 'cancelled'].includes(rerun.status) && rerun;
  }, '重试没有结束', 300_000);
  assert.equal(again.status, 'failed', `重试的运行是 ${again.status}`);
  const errors = await until(async () => {
    const { entries } = await api('GET', `/team/v1/issues/${issue.id}/timeline`);
    const rows = entries.filter((e) => e.type === 'comment' && e.comment_type === 'system');
    return rows.length === 2 && rows;
  }, '两次失败没有各留一条运行报错');
  assert.equal(errors[0].content.trim(), errors[1].content.trim(), '两次报错内容不一样，这条用例的前提不成立');

  await openIssue(space, issue);
  const tags = page.locator('[data-system-comment]');
  await tags.first().waitFor();
  assert.equal(await tags.count(), 1, '同样的运行报错没有合并成一条');
  const card = page.locator('[data-comment-id]').filter({ has: page.locator('[data-system-comment]') });
  assert.equal((await card.locator('[data-repeat]').innerText()).trim(), '×2', '合并后的运行报错没有标「×2」');
  await card.getByRole('button', { name: '重试这次运行', exact: true }).waitFor();
  const firstLine = errors[1].content.trim().split('\n')[0];
  assert.ok(!(await card.innerText()).includes(firstLine), '没点「查看日志」就露出了报错原文');
  await press(card.getByRole('button', { name: '查看日志', exact: true }));
  await card.getByText(firstLine, { exact: false }).first().waitFor();
});

test(acc.case('D-2050', '运行失败卡片的「重试」旁边有「全新会话重试」，点它起的新运行挂在原运行的重试链上'), weekly, async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await api('POST', `/team/v1/projects/${project.id}/resources`, {
    body: { kind: 'awb', ref: { source: 'git', git_url: 'https://acc-unreachable.invalid/acc/broken.git' } },
  });
  const issue = await createIssue(space, { status: 'todo', project_id: project.id, assignee_type: 'employee', assignee_id: emp.id });
  const run = await finishedRun(issue);
  assert.equal(run.status, 'failed', `仓库拉不下来，运行却是 ${run.status}`);
  await openIssue(space, issue);
  const card = page.locator(`[data-failed-run="${run.id}"]`);
  await card.waitFor();
  await card.getByRole('button', { name: '重试', exact: true }).waitFor();
  await press(card.getByRole('button', { name: '全新会话重试', exact: true }));
  await until(async () => (await runsOf(issue)).find((r) => r.rerun_of_run_id === run.id), '点了全新会话重试没有新运行', 60_000);
});

test(acc.case('D-1807', '数字员工的评论头部有运行日志按钮，点开是这次运行的执行记录'), weekly, async () => {
  const space = await createSpace();
  const emp = await createEmployee(space, '按任务描述做，做完回复 OK。');
  const issue = await createIssue(space, {
    status: 'todo',
    assignee_type: 'employee',
    assignee_id: emp.id,
    description: '在任务下回复 OK，最后把任务状态改成 in_review。不做别的。',
  });
  const run = await finishedRun(issue);
  assert.equal(run.status, 'completed', `运行没成功：${run.failure_reason} ${run.error ?? ''}`);
  await openIssue(space, issue);

  const reply = page.locator('[data-comment-id]').filter({ has: page.locator(`[data-comment-run-log="${run.id}"]`) }).first();
  await press(reply.getByRole('button', { name: '打开完整日志', exact: true }));
  const dialog = page.getByRole('dialog', { name: new RegExp(`${emp.name} · 执行记录`) });
  await dialog.locator('[data-status="completed"]').getByText('已完成').waitFor();
});

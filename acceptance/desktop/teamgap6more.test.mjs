// Team · 体验对齐 Multica 第六轮 · 少一步（桌面）：D-1760 ~ D-1767。
// D-1760 空间唤醒清单行内改提示词、开关、搜索、按数字员工筛选；D-1761 清单里「新建唤醒」是侧边浮层，Ctrl+Enter 提交；
// D-1762 技能文件树每行「⋯」编辑 / 重命名 / 删除；D-1763 技能列表行尾「⋯」挂到数字员工 / 删除；
// D-1764 评论框 @ 候选列表 Ctrl+N / P / J / K 移动高亮；D-1765 命令面板 Ctrl+N / P / J / K，面板开着时 Ctrl+K 不关面板；
// D-1766 命令面板「复制任务链接」，粘贴进评论变任务卡片；D-1767「我的任务」有「全部」页签。
// 团队空间、数字员工、任务、技能经控制面对外接口准备，收尾经接口删团队空间和数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, pickOption, press, seen, TEAM_MODEL, test, USER } from './desktop.mjs';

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

before(async () => {
  ({ page } = await app());
  const r = await api('POST', '/auth/login', { token: null, body: { username: USER, password: PASSWORD } });
  me = { token: String(r.node_token), userId: String(r.user.id) };
});
after(async () => {
  const errors = [];
  for (const fn of cleanups.reverse()) {
    try { await fn(); } catch (error) { errors.push(error); }
  }
  try {
    if (page) await go(page, '#/cc-agent');
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾失败');
});

async function until(pred, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await page.waitForTimeout(200);
  }
  assert.fail(label);
}

async function createSpace() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

async function createEmployee(space) {
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space' },
  });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  return emp;
}

const createIssue = (space, body = {}) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });
const wakeupsOf = (issue) => api('GET', `/team/v1/issues/${issue.id}/wakeups`);
const wakeEvent = (issue, emp, instruction) => api('POST', `/team/v1/issues/${issue.id}/wakeups`, {
  body: { employee_id: emp.id, instruction, event_types: ['comment.created'], mode: 'continuous' },
});

test(acc.case('D-1760', 'acc- 空间唤醒清单（自动化页「唤醒」页签）有两条规则：行尾铅笔直接改提示词；开关关掉后这行离开「待唤醒或执行中」、在「已结束」里再打开就回来；搜数字员工名只剩那一行；筛选「唤醒对象」只剩所选员工的'), async () => {
  const space = await createSpace();
  const [e1, e2] = [await createEmployee(space), await createEmployee(space)];
  const [i1, i2] = [await createIssue(space), await createIssue(space)];
  await wakeEvent(i1, e1, 'acc-旧提示词');
  await wakeEvent(i2, e2, 'acc-另一条');

  await go(page, `#/team/${space.id}/autopilots?tab=wakeups`);
  const panel = page.getByTestId('workspace-wakeups');
  const rows = panel.getByTestId('wakeup-inventory-row');
  await until(async () => (await rows.count()) === 2, '清单里没有两条规则');
  const rowOf = (emp) => rows.filter({ hasText: emp.name });

  // 行内改提示词：不进任务详情
  await press(rowOf(e1).getByRole('button', { name: '编辑提示词', exact: true }));
  const pop = page.getByRole('dialog', { name: '编辑提示词' });
  const box = pop.getByRole('textbox', { name: '唤醒后要做什么', exact: true });
  await box.waitFor();
  assert.equal(await box.inputValue(), 'acc-旧提示词', '浮层里不是这条规则当前的提示词');
  await box.fill('acc-新提示词');
  await press(pop.getByRole('button', { name: '保存', exact: true }));
  await pop.waitFor({ state: 'detached' });
  await until(async () => (await wakeupsOf(i1))[0].instruction === 'acc-新提示词', '改的提示词没存到服务端');

  // 开关：关掉后离开「待唤醒或执行中」，在「已结束」里再打开
  const toggle = (emp) => rowOf(emp).getByRole('switch', { name: `${emp.name} 的唤醒`, exact: true });
  await press(toggle(e1));
  await until(async () => (await rows.count()) === 1, '关掉开关后这行还在「待唤醒或执行中」');
  assert.equal((await wakeupsOf(i1))[0].enabled, false, '服务端这条规则没关掉');
  await press(panel.getByRole('tab', { name: /^已结束/ }));
  await until(async () => (await rows.count()) === 1 && (await rows.first().innerText()).includes(e1.name), '「已结束」里没有刚关掉的这条');
  await press(toggle(e1));
  await until(async () => (await wakeupsOf(i1))[0].enabled === true, '在「已结束」里再打开，服务端没恢复');
  await press(panel.getByRole('tab', { name: /^待唤醒或执行中/ }));
  await until(async () => (await rows.count()) === 2, '再打开后这行没回到「待唤醒或执行中」');

  // 搜索：数字员工名也能搜
  const search = panel.getByRole('searchbox', { name: '搜索任务或数字员工', exact: true });
  await search.fill(e2.name);
  await until(async () => (await rows.count()) === 1 && (await rows.first().innerText()).includes(e2.name), '搜数字员工名后不是只剩它那一行');
  await search.fill('');
  await until(async () => (await rows.count()) === 2, '清空搜索后两条没回来');

  // 筛选唤醒对象
  await press(panel.getByRole('button', { name: '所有数字员工', exact: true }));
  await press(page.getByRole('option', { name: e1.name, exact: true }));
  await until(async () => (await rows.count()) === 1 && (await rows.first().innerText()).includes(e1.name), '按唤醒对象筛选后不是只剩所选员工的');
});

test(acc.case('D-1761', 'acc- 空间唤醒清单点「新建唤醒」→ 侧边浮层（不是整屏弹窗）：先挑任务，再选条件、对象、写提示词，在提示词里按 Ctrl+Enter 直接创建，清单里多出这一行'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const issue = await createIssue(space);

  await go(page, `#/team/${space.id}/autopilots?tab=wakeups`);
  const panel = page.getByTestId('workspace-wakeups');
  await panel.waitFor();
  await press(panel.getByRole('button', { name: '新建唤醒', exact: true }));
  const pop = page.getByRole('dialog', { name: '新建唤醒' });
  await pop.waitFor();
  assert.equal(await page.locator('[role="dialog"][aria-modal="true"]').count(), 0, '新建唤醒不该是带遮罩的整屏模态');
  await press(pop.getByRole('button', { name: new RegExp(issue.title) }));
  await pickOption(pop.getByLabel('当', { exact: true }), { value: 'at' });
  await pickOption(pop.getByLabel('时间', { exact: true }), { value: '1h' });
  await pickOption(pop.getByLabel('唤醒', { exact: true }), { value: emp.id });
  const text = pop.getByLabel('唤醒后要做什么', { exact: true });
  await text.fill('acc-清单里新建');
  await text.press('Control+Enter');
  await pop.waitFor({ state: 'detached' });

  const saved = await wakeupsOf(issue);
  assert.equal(saved.length, 1, '按 Ctrl+Enter 后服务端没有这条唤醒');
  assert.equal(saved[0].instruction, 'acc-清单里新建');
  assert.equal(saved[0].kind, 'at');
  const rows = panel.getByTestId('wakeup-inventory-row');
  await until(async () => (await rows.count()) === 1 && (await rows.first().innerText()).includes(emp.name), '清单里没有出现新建的这一行');
});

test(acc.case('D-1762', 'acc- 技能详情文件树：鼠标放到 refs/a.md 这行出「⋯」→ 重命名成 docs/c.md，内容 AAA 还在、文件 id 不变，服务端多一个版本；改成已有的名字提示「已经有同名文件了」；「编辑」把光标放进原文框；「删除」确认后文件消失；SKILL.md 的菜单只有「编辑」'), async () => {
  const space = await createSpace();
  const skill = await api('POST', `/team/v1/spaces/${space.id}/skills`, {
    body: { name: accName('skill'), content: '# acc', files: [{ path: 'refs/a.md', content: 'AAA' }, { path: 'b.md', content: 'BBB' }] },
  });
  const filesOf = () => api('GET', `/team/v1/skills/${skill.id}/files`);
  const old = (await filesOf()).find((f) => f.path === 'refs/a.md');
  const versionBefore = (await api('GET', `/team/v1/skills/${skill.id}`)).version;
  await go(page, `#/team/${space.id}/skills/${skill.id}`);

  await press(page.getByRole('button', { name: 'SKILL.md 的操作', exact: true }));
  await page.getByRole('menuitem', { name: '编辑', exact: true }).waitFor();
  assert.equal(await page.getByRole('menuitem').count(), 1, 'SKILL.md 的菜单只该有「编辑」');
  await page.keyboard.press('Escape');

  await press(page.getByRole('button', { name: 'refs/a.md 的操作', exact: true }));
  await press(page.getByRole('menuitem', { name: '重命名', exact: true }));
  const input = page.getByRole('textbox', { name: 'refs/a.md 的新路径', exact: true });
  await input.fill('b.md');
  await input.press('Enter');
  await seen(page.getByText('已经有同名文件了。', { exact: true }), '改成已有的文件名没有提示');
  await input.fill('docs/c.md');
  await input.press('Enter');
  await until(async () => (await filesOf()).some((f) => f.path === 'docs/c.md'), '重命名没落到服务端');
  const moved = (await filesOf()).find((f) => f.path === 'docs/c.md');
  assert.equal(moved.id, old.id, '重命名后文件 id 变了（成了删了重建）');
  assert.equal(moved.content, 'AAA', '重命名后内容丢了');
  assert.equal(((await filesOf()).filter((f) => f.path === 'refs/a.md')).length, 0, '旧路径还在');
  assert.ok((await api('GET', `/team/v1/skills/${skill.id}`)).version > versionBefore, '重命名没有产生新版本');
  await seen(page.getByRole('button', { name: 'docs/c.md', exact: true }), '文件树里没有显示新路径');

  await press(page.getByRole('button', { name: 'b.md 的操作', exact: true }));
  await press(page.getByRole('menuitem', { name: '编辑', exact: true }));
  await until(async () => page.evaluate(() => document.activeElement?.tagName === 'TEXTAREA'), '点「编辑」后光标没进原文框');

  await press(page.getByRole('button', { name: 'b.md 的操作', exact: true }));
  await press(page.getByRole('menuitem', { name: '删除', exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }));
  await until(async () => !(await filesOf()).some((f) => f.path === 'b.md'), '删除没落到服务端');
});

test(acc.case('D-1763', 'acc- 技能列表有 A、B 两个 skill 和一名数字员工：A 行尾「⋯」→「挂到数字员工」→ 点员工名，A 挂上、B 没动，不用先勾选；再点 A 的「⋯」→ 删除并确认 → A 消失、B 还在'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const a = await api('POST', `/team/v1/spaces/${space.id}/skills`, { body: { name: accName('skill-a'), content: '# a' } });
  const b = await api('POST', `/team/v1/spaces/${space.id}/skills`, { body: { name: accName('skill-b'), content: '# b' } });
  await go(page, `#/team/${space.id}/skills`);
  await seen(page.getByRole('button', { name: `${a.name} 的操作`, exact: true }), '列表行尾没有「⋯」');

  await press(page.getByRole('button', { name: `${a.name} 的操作`, exact: true }));
  await press(page.getByRole('menuitem', { name: '挂到数字员工', exact: true }));
  await press(page.getByRole('menuitem', { name: emp.name, exact: true }));
  const attached = async (skill) => (await api('GET', `/team/v1/employees/${emp.id}`)).skills?.some((s) => s.id === skill.id);
  await until(() => attached(a), 'A 没有挂到数字员工');
  assert.ok(!(await attached(b)), 'B 不该被挂上');
  assert.equal(await page.getByText(/已选择/).count(), 0, '行菜单不该选中行、弹出底部浮条');

  await press(page.getByRole('button', { name: `${a.name} 的操作`, exact: true }));
  await press(page.getByRole('menuitem', { name: '删除', exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }));
  await until(async () => {
    const names = (await api('GET', `/team/v1/spaces/${space.id}/skills`)).map((s) => s.name);
    return !names.includes(a.name) && names.includes(b.name);
  }, '删除后 A 没消失或 B 被误删');
});

test(acc.case('D-1764', 'acc- 任务评论框输入 @acc-emp 列出两个数字员工，第一项高亮：Ctrl+N 高亮到第二项，Ctrl+P 回第一项，Ctrl+J 再到第二项，Ctrl+K 回第一项（不弹出命令面板）；再 Ctrl+N 选到第二项回车 → 评论框里插入的就是它'), async () => {
  const space = await createSpace();
  await createEmployee(space);
  await createEmployee(space);
  const issue = await createIssue(space);
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  const composer = page.getByRole('textbox', { name: /^写评论/ });
  await composer.waitFor();
  await composer.pressSequentially('@acc-emp');
  const list = page.getByRole('listbox', { name: '提及' });
  const options = list.getByRole('option');
  await until(async () => (await options.count()) >= 2, '提及候选不够两个');
  const activeIndex = () => options.evaluateAll((els) => els.findIndex((el) => el.getAttribute('aria-selected') === 'true'));
  assert.equal(await activeIndex(), 0, '刚弹出时第一项不是高亮');
  for (const [key, want] of [['Control+N', 1], ['Control+P', 0], ['Control+J', 1], ['Control+K', 0]]) {
    await page.keyboard.press(key);
    assert.equal(await activeIndex(), want, `${key} 之后高亮不在第 ${want + 1} 项`);
  }
  assert.equal(await page.getByRole('combobox', { name: '搜索，或输入要做的事…' }).count(), 0, '候选列表开着时 Ctrl+K 不该弹出命令面板');

  await page.keyboard.press('Control+N');
  const picked = (await options.nth(1).innerText()).split('\n')[0].trim();
  await page.keyboard.press('Enter');
  await until(async () => (await composer.innerText()).includes(picked), `回车后评论框里不是第二项（${picked}）`);
});

test(acc.case('D-1765', 'acc- 命令面板里搜 3 个同名前缀的任务：Ctrl+N 高亮下移一行，Ctrl+J 再下移，Ctrl+P 上移，Ctrl+K 再上移，面板始终开着；在第一行按 Ctrl+P 回绕到最后一行，回车跳到那个任务'), async () => {
  const space = await createSpace();
  const word = accName('find');
  const issues = [];
  for (const n of [1, 2, 3]) issues.push(await createIssue(space, { title: `${word} ${n}` }));
  await go(page, `#/team/${space.id}/issues`);
  await page.getByRole('button', { name: /^搜索/ }).waitFor();
  await page.keyboard.press('Control+K');
  const box = page.getByRole('combobox', { name: '搜索，或输入要做的事…' });
  await box.fill(word);
  const options = page.getByRole('option');
  await until(async () => (await options.count()) === 3, '搜索结果不是 3 个任务');
  const activeIndex = () => options.evaluateAll((els) => els.findIndex((el) => el.getAttribute('aria-selected') === 'true'));
  assert.equal(await activeIndex(), 0);
  for (const [key, want] of [['Control+N', 1], ['Control+J', 2], ['Control+P', 1], ['Control+K', 0]]) {
    await box.press(key);
    assert.equal(await activeIndex(), want, `${key} 之后高亮不在第 ${want + 1} 行`);
    assert.equal(await box.count(), 1, `${key} 把命令面板关了`);
  }
  const texts = await options.allInnerTexts();
  await box.press('Control+P');
  assert.equal(await activeIndex(), 2, '第一行按 Ctrl+P 没有回绕到最后一行');
  await box.press('Enter');
  const last = issues.find((i) => texts[2].includes(i.identifier));
  await until(async () => page.url().includes(`/issues/${last.id}`), '回车后没跳到高亮的最后一个任务');
});

test(acc.case('D-1766', 'acc- 打开任务详情后 Ctrl+K，搜「复制」→ 有「复制任务链接」，回车 → 提示「已复制任务链接」；在评论框粘贴 → 变成这个任务的卡片（含任务编号），不是一串 mention:// 文字'), async () => {
  const space = await createSpace();
  const target = await createIssue(space);
  const host = await createIssue(space);
  await go(page, `#/team/${space.id}/issues/${target.id}`);
  const title = page.getByRole('textbox', { name: '标题', exact: true });
  await until(async () => (await title.inputValue().catch(() => '')) === target.title, '没打开目标任务');
  await page.keyboard.press('Control+K');
  const box = page.getByRole('combobox', { name: '搜索，或输入要做的事…' });
  await box.fill('复制');
  const command = page.getByRole('option', { name: '复制任务链接', exact: true });
  await seen(command, '命令面板里没有「复制任务链接」');
  await press(command);
  await seen(page.getByText(/已复制任务链接/), '没有提示已复制');
  await box.waitFor({ state: 'detached' });

  await go(page, `#/team/${space.id}/issues/${host.id}`);
  const composer = page.getByRole('textbox', { name: /^写评论/ });
  await composer.waitFor();
  await composer.click();
  await page.keyboard.press('Control+V');
  const chip = composer.locator('[data-mention="issue"]');
  await until(async () => (await chip.count()) === 1 && (await chip.innerText()).includes(target.identifier), `粘贴后评论框里没有 ${target.identifier} 的任务卡片`);
  assert.ok(!(await composer.innerText()).includes('mention://'), '粘贴后评论框里露出了 mention:// 原文');
});

test(acc.case('D-1767', 'acc-「我的任务」默认「分配给我」只有分给我的；点「全部」→ 地址带 scope=all，分给我的、我创建的、我的数字员工负责的都在；点回「分配给我」又只剩分给我的'), async () => {
  const space = await createSpace();
  const emp = await createEmployee(space);
  const assigned = await createIssue(space, { assignee_type: 'member', assignee_id: me.userId, suppress_run: true });
  const created = await createIssue(space, { suppress_run: true });
  const agent = await createIssue(space, { assignee_type: 'employee', assignee_id: emp.id, suppress_run: true });
  await go(page, `#/team/${space.id}/my-issues`);
  const shown = async (issue) => (await page.getByText(issue.title, { exact: true }).count()) > 0;
  await until(() => shown(assigned), '「分配给我」里没有分给我的任务');
  assert.ok(!(await shown(created)) && !(await shown(agent)), '「分配给我」里混进了别的任务');

  const tabs = page.getByRole('tablist', { name: '我的任务', exact: true });
  await press(tabs.getByRole('tab', { name: '全部', exact: true }));
  await until(async () => (await shown(assigned)) && (await shown(created)) && (await shown(agent)), '「全部」没有列全三类任务');
  assert.ok((await page.evaluate(() => location.hash)).includes('scope=all'), '地址上没有 scope=all');

  await press(tabs.getByRole('tab', { name: '分配给我', exact: true }));
  await until(async () => (await shown(assigned)) && !(await shown(created)) && !(await shown(agent)), '回到「分配给我」后列表没收窄');
});

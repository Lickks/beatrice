// Team · 任务看板与列表（桌面，补齐 Multica 第三轮）：D-1200 ~ D-1207。
// 看板卡片就地改、列表行拖改状态、非手动排序的拖动提示、工作流不收的状态、「工作中」悬停卡、筛选项任务数、空列、列表行首复选框。
// 团队空间、数字员工、任务经控制面对外接口准备；收尾删团队空间和数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, TEAM_MODEL, test, USER, WEEKLY } from './desktop.mjs';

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

const viewMenu = () => page.getByRole('button', { name: /^视图：/ });
async function chooseMode(name) {
  await viewMenu().click(); // radix 菜单用真实点击打开
  await press(page.getByRole('menuitemradio', { name, exact: true }));
}

/** 原生拖放：逐步派发事件，中间能看到拖动中的样子 */
async function dragStart(source) {
  const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
  await source.dispatchEvent('dragstart', { dataTransfer });
  return dataTransfer;
}
const dragOver = (target, dataTransfer) => target.dispatchEvent('dragover', { dataTransfer });
async function dragEnd(source, target, dataTransfer) {
  await target.dispatchEvent('drop', { dataTransfer });
  await source.dispatchEvent('dragend', { dataTransfer });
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

test(acc.case('D-1200', '看板卡片上直接改优先级 / 负责人 / 截止日期：点图标选值，服务端当场变，不会打开任务详情'), async () => {
  const space = await createSpace();
  const card = await createIssue(space, { priority: 'none', due_date: '2030-03-01' });
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('看板');
  const el = page.locator(`[data-issue-id="${card.id}"]`);
  await el.waitFor();

  await press(el.getByTestId('card-priority'));
  await press(page.getByRole('option', { name: '紧急' }));
  await until(async () => (await getIssue(card)).priority === 'urgent', '点优先级图标选「紧急」后服务端优先级没变');

  await press(el.getByTitle('未分配', { exact: true }));
  await press(page.getByRole('listbox', { name: '负责人' }).getByRole('option').nth(1)); // 第 0 项是「未分配」，这个空间里第 1 项就是我
  await until(async () => (await getIssue(card)).assignee_id === me.userId, '在卡片上选负责人后服务端负责人没变成我');

  await press(el.getByTestId('card-dates').getByRole('button', { name: '截止日期', exact: true }));
  await press(page.locator('[data-date="2030-04-02"]'));
  await until(async () => (await getIssue(card)).due_date === '2030-04-02', '在卡片上改截止日期后服务端日期没变');

  assert.ok(!page.url().includes(`/issues/${card.id}`), '在卡片上改属性时打开了任务详情');
});

test(acc.case('D-1201', '列表里把一行拖到另一个状态组：任务状态改成那一组；拖回原组什么都不发生'), async () => {
  const space = await createSpace();
  const row = await createIssue(space, { status: 'todo' });
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('列表');
  const el = page.locator(`[data-issue-id="${row.id}"]`);
  await el.waitFor();

  const same = await dragStart(el);
  await dragOver(page.locator('section[data-status="todo"]'), same);
  await dragEnd(el, page.locator('section[data-status="todo"]'), same);
  await page.waitForTimeout(500);
  assert.equal((await getIssue(row)).status, 'todo', '拖回原来的组，状态却变了');

  const data = await dragStart(el);
  await dragOver(page.locator('section[data-status="in_progress"]'), data);
  await dragEnd(el, page.locator('section[data-status="in_progress"]'), data);
  await until(async () => (await getIssue(row)).status === 'in_progress', '把行拖到「进行中」组后服务端状态没变');
  await page.locator(`section[data-status="in_progress"] [data-issue-id="${row.id}"]`).waitFor();
});

test(acc.case('D-1202', '排序不是「手动」时：拖着看板卡片经过一列，列上盖「按 X 排序」；在同一列内落到别处，提示切换到手动排序，位置不变'), async () => {
  const space = await createSpace();
  const first = await createIssue(space, { status: 'todo' });
  await createIssue(space, { status: 'todo' });
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('看板');
  await press(page.getByRole('button', { name: '显示', exact: true }));
  await press(page.getByRole('button', { name: '排序', exact: true }));
  await press(page.getByRole('option', { name: '创建时间', exact: true }));
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  const el = page.locator(`[data-issue-id="${first.id}"]`);
  await el.waitFor();
  const before = (await getIssue(first)).position;

  const todo = page.locator('section[data-status="todo"]');
  const data = await dragStart(el);
  await dragOver(todo, data);
  const overlay = todo.getByTestId('ordered-by');
  await overlay.waitFor();
  assert.match(await overlay.innerText(), /^按.+排序$/, '拖着卡片经过时，列上没有写「按 X 排序」');
  await dragEnd(el, todo, data);
  await page.getByText(/才能调整同一列内的顺序/).first().waitFor();
  assert.equal((await getIssue(first)).position, before, '提示之后卡片的位置还是变了');
});

test(acc.case('D-1203', '任务所在项目的工作流里没有的状态：拖着卡片时那一列盖斜纹，落下弹提示说明，任务状态不变；列表里同理'), async () => {
  const space = await createSpace();
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  const flow = await api('POST', `/team/v1/spaces/${space.id}/workflows`, {
    body: { name: accName('flow'), steps: ['in_progress', 'in_review'].map((status_key) => ({ status_key })) },
  });
  await api('POST', `/team/v1/projects/${project.id}/workflow`, { body: { workflow_id: flow.id } });
  const row = await createIssue(space, { status: 'in_progress', project_id: project.id });
  await go(page, `#/team/${space.id}/issues`);

  for (const mode of ['看板', '列表']) {
    await chooseMode(mode);
    const el = page.locator(`[data-issue-id="${row.id}"]`);
    await el.waitFor();
    const done = page.locator('section[data-status="done"]');
    const data = await dragStart(el);
    await dragOver(done, data);
    await done.getByTestId('drop-blocked').waitFor();
    assert.equal(await page.locator('section[data-status="in_review"]').getByTestId('drop-blocked').count(), 0, `${mode}：工作流里有的状态也盖了斜纹`);
    await dragEnd(el, done, data);
    await page.getByText(new RegExp(`不在「${flow.name}」工作流中`)).first().waitFor();
    assert.equal((await getIssue(row)).status, 'in_progress', `${mode}：落在工作流不收的状态上，任务状态却变了`);
  }
});

test(acc.case('D-1204', '任务上有数字员工在跑：看板卡片的「工作中」徽标悬停约 0.9 秒弹出卡片，列出这次运行的员工、「正在工作」和已跑多久（每秒走字）；点卡片不打开详情'), weekly, async () => {
  const space = await createSpace();
  const worker = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', instructions: '收到任何任务都先用 Bash 执行 `sleep 120`，结束后只回复 OK，不做别的。' },
  });
  cleanups.unshift(async () => {
    await admin('admin_operator_node_data_cleanup', { name: worker.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: worker.username });
  });
  cleanups.unshift(async () => {
    for (const r of await api('GET', `/team/v1/spaces/${space.id}/runs?status=active&limit=500`)) await api('POST', `/team/v1/runs/${r.id}/cancel`);
  });
  const busy = await createIssue(space, { status: 'todo', assignee_type: 'employee', assignee_id: worker.id });
  await until(async () => (await api('GET', `/team/v1/issues/${busy.id}/runs`)).some((r) => r.status === 'running'), '数字员工的运行没开始', 300_000);

  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('看板');
  const badge = page.locator(`[data-issue-id="${busy.id}"]`).getByTestId('working-badge');
  await badge.waitFor();
  const hovered = Date.now();
  await badge.hover();
  const card = page.getByTestId('working-hover');
  await card.waitFor();
  assert.ok(Date.now() - hovered >= 800, '悬停卡没等约 0.9 秒就弹出了');
  const text = await card.innerText();
  assert.ok(text.includes('1 次运行进行中') && text.includes(worker.name) && text.includes('正在工作'), `悬停卡内容不对：${text}`);
  const row = card.locator('li');
  const first = await row.innerText();
  await until(async () => (await row.innerText()) !== first, '悬停卡里的已运行时间没有走字', 5_000);
  await card.click();
  assert.ok(!page.url().includes(`/issues/${busy.id}`), '点悬停卡打开了任务详情');
});

test(acc.case('D-1205', '筛选菜单里每个选项右边写着命中的任务数；已选的条件只收窄其它维度，本维度的数字不变'), async () => {
  const space = await createSpace();
  await createIssue(space, { priority: 'high', status: 'todo' });
  await createIssue(space, { priority: 'high', status: 'in_progress' });
  await createIssue(space, { priority: 'low', status: 'in_progress' });
  await go(page, `#/team/${space.id}/issues`);
  await page.locator('[data-issue-id]').nth(2).waitFor();
  const count = (name) => page.getByRole('option', { name, exact: true }).getByTestId('facet-count');

  await press(page.getByRole('button', { name: '筛选', exact: true }));
  await press(page.getByRole('button', { name: '优先级', exact: true }));
  await until(async () => (await count('高').count()) === 1 && (await count('高').innerText()) === '2', '「高」旁边的任务数不是 2');
  assert.equal(await count('低').innerText(), '1', '「低」旁边的任务数不是 1');
  await press(page.getByRole('option', { name: '高', exact: true }));
  await until(async () => (await count('低').innerText()) === '1', '选了「高」之后，本维度「低」的数字变了');
  await page.keyboard.press('Escape');
  await press(page.getByRole('button', { name: '状态', exact: true }));
  await until(async () => (await count('进行中').innerText()) === '1', '选了优先级「高」之后，状态「进行中」没收窄到 1');
  await page.keyboard.press('Escape');
});

test(acc.case('D-1206', '看板里没有任务的列写「无任务」，有任务的列不写'), async () => {
  const space = await createSpace();
  await createIssue(space, { status: 'todo' });
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('看板');
  await page.locator('section[data-status="in_progress"]').getByText('无任务', { exact: true }).waitFor();
  assert.equal(await page.locator('section[data-status="todo"]').getByText('无任务', { exact: true }).count(), 0, '有任务的列也写了「无任务」');
});

test(acc.case('D-1207', '列表行首固定一格：平时是优先级图标；鼠标放到行上换成复选框，勾上后出批量操作条'), async () => {
  const space = await createSpace();
  const row = await createIssue(space, { priority: 'high' });
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('列表');
  const el = page.locator(`[data-issue-id="${row.id}"]`);
  await el.waitFor();
  const box = el.getByRole('checkbox');
  const opacity = async () => Number(await box.evaluate((n) => getComputedStyle(n).opacity));
  assert.equal(await opacity(), 0, '没悬停时复选框就露着');
  const before = await box.boundingBox();
  await el.hover();
  await until(async () => (await opacity()) === 1, '鼠标放到行上，复选框没有出现');
  const after = await box.boundingBox();
  assert.deepEqual(after, before, '复选框出现时，这一格的位置或大小变了');
  await box.check();
  await page.getByRole('toolbar', { name: '批量操作' }).waitFor();
  await box.uncheck();
});

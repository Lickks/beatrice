// Team · 跟手拖动（桌面，体验对齐 Multica 第四轮）：D-1420 ~ D-1428。
// 看板跨列 / 列内排序、列表同组排序 / 跨组、拖到交接列的提示、看板空白处平移、落下不闪回旧列、
// 工作流编辑器步骤排序、状态库排序、管理视图排序。全部用真鼠标（dnd-kit 认指针事件，不认 HTML5 拖放事件）。
// 团队空间、数字员工、任务经控制面对外接口准备；收尾删团队空间和数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, TEAM_MODEL, test, USER } from './desktop.mjs';
import { dragDrop, dragHover, pointOf } from './dnd.mjs';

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
const byPosition = async (space, status) =>
  (await api('GET', `/team/v1/spaces/${space.id}/issues?status=${status}&sort=position`)).issues.map((i) => i.id);
/** 一个状态列 / 组里卡片或行的任务 id，按页面上从上到下 */
const idsIn = (section) => section.locator('[data-issue-id]').evaluateAll((els) => els.map((e) => e.getAttribute('data-issue-id')));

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

async function chooseMode(name) {
  await page.getByRole('button', { name: /^视图：/ }).click(); // radix 菜单用真实点击打开
  await press(page.getByRole('menuitemradio', { name, exact: true }));
}

const column = (status) => page.locator(`section[data-status="${status}"]`);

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

test(acc.case('D-1420', '看板：按住卡片拖到另一列，没松手时卡片已经在那一列里；按 Esc 取消，卡片回原列、状态不变；再拖一次松开，状态才变'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { status: 'todo' });
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('看板');
  const card = page.locator(`[data-issue-id="${issue.id}"]`);
  await card.waitFor();

  await dragHover(page, card, column('in_progress'));
  await column('in_progress').locator(`[data-issue-id="${issue.id}"]`).waitFor();
  assert.equal(await column('todo').locator(`[data-issue-id="${issue.id}"]`).count(), 0, '拖到「进行中」上方时，卡片还留在「待办」列');
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await column('todo').locator(`[data-issue-id="${issue.id}"]`).waitFor();
  assert.equal(await column('in_progress').locator(`[data-issue-id="${issue.id}"]`).count(), 0, 'Esc 取消后卡片还在「进行中」列');
  await page.waitForTimeout(500);
  assert.equal((await getIssue(issue)).status, 'todo', 'Esc 取消的拖动改了任务状态');

  await dragDrop(page, card, column('in_progress'));
  await until(async () => (await getIssue(issue)).status === 'in_progress', '松开后任务状态没变成进行中');
  await column('in_progress').locator(`[data-issue-id="${issue.id}"]`).waitFor();
});

test(acc.case('D-1421', '看板：「待办」列 3 张卡片，把最下面一张拖到最上面一张的位置 → 卡片顺序立即变，服务端按位置排的顺序一致，刷新后不变'), async () => {
  const space = await createSpace();
  for (let i = 0; i < 3; i += 1) await createIssue(space, { status: 'todo' });
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('看板');
  await column('todo').locator('[data-issue-id]').nth(2).waitFor();
  const [first, mid, last] = await idsIn(column('todo'));

  await dragDrop(page, page.locator(`[data-issue-id="${last}"]`), page.locator(`[data-issue-id="${first}"]`));
  await until(async () => (await idsIn(column('todo'))).join() === [last, first, mid].join(), '拖完后列里的顺序不是 最后一张,第一张,中间一张');
  await until(async () => (await byPosition(space, 'todo')).join() === [last, first, mid].join(), '服务端按位置排的顺序没跟上');
  await go(page, `#/team/${space.id}/issues`);
  await column('todo').locator('[data-issue-id]').nth(2).waitFor();
  assert.equal((await idsIn(column('todo'))).join(), [last, first, mid].join(), '刷新后顺序变回去了');
});

test(acc.case('D-1422', '列表：同一个状态组里把第一行拖到最后一行的位置 → 组内顺序变且刷新后不变；再把这一行拖到「进行中」组 → 状态变成进行中'), async () => {
  const space = await createSpace();
  for (let i = 0; i < 3; i += 1) await createIssue(space, { status: 'todo' });
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('列表');
  await column('todo').locator('[data-issue-id]').nth(2).waitFor();
  const [first, mid, last] = await idsIn(column('todo'));

  await dragDrop(page, page.locator(`[data-issue-id="${first}"]`), page.locator(`[data-issue-id="${last}"]`));
  await until(async () => (await idsIn(column('todo'))).join() === [mid, last, first].join(), '同组拖完后组内顺序不是 中间,最后,第一');
  await until(async () => (await byPosition(space, 'todo')).join() === [mid, last, first].join(), '服务端按位置排的顺序没跟上');
  await go(page, `#/team/${space.id}/issues`);
  await column('todo').locator('[data-issue-id]').nth(2).waitFor();
  assert.equal((await idsIn(column('todo'))).join(), [mid, last, first].join(), '刷新后组内顺序变回去了');

  await dragDrop(page, page.locator(`[data-issue-id="${mid}"]`), column('in_progress'));
  await until(async () => (await getIssue({ id: mid })).status === 'in_progress', '拖到「进行中」组后状态没变');
  await column('in_progress').locator(`[data-issue-id="${mid}"]`).waitFor();
});

test(acc.case('D-1423', '项目工作流里「进行中」交给我、「待验收」交给数字员工：拖着该项目的任务经过「进行中」列，列里写虚线提示「松开后交给 X」；经过「待验收」写「松开后交给 X，并开始运行」；经过没有交接的「待办」列没有提示；Esc 取消后提示消失、状态不变'), async () => {
  const space = await createSpace();
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', instructions: '只回复 OK，不做别的。' },
  });
  cleanups.unshift(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  const flow = await api('POST', `/team/v1/spaces/${space.id}/workflows`, {
    body: {
      name: accName('flow'),
      steps: [
        { status_key: 'todo' },
        { status_key: 'in_progress', handler: { type: 'member', id: me.userId } },
        { status_key: 'in_review', handler: { type: 'employee', id: emp.id } },
      ],
    },
  });
  await api('POST', `/team/v1/projects/${project.id}/workflow`, { body: { workflow_id: flow.id } });
  const issue = await createIssue(space, { status: 'todo', project_id: project.id });
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('看板');
  const card = page.locator(`[data-issue-id="${issue.id}"]`);
  await card.waitFor();

  await dragHover(page, card, column('in_progress'));
  const hint = column('in_progress').getByTestId('drop-hint');
  await hint.waitFor();
  assert.match(await hint.innerText(), /^松开后交给 .+$/, '经过「进行中」列时提示不对');
  assert.ok(!/开始运行/.test(await hint.innerText()), '交给成员的列不该写「并开始运行」');

  const review = column('in_review');
  const end = await pointOf(page, review);
  await page.mouse.move(end.x, end.y, { steps: 12 });
  const runHint = review.getByTestId('drop-hint');
  await runHint.waitFor();
  assert.match(await runHint.innerText(), /^松开后交给 .+，并开始运行$/, '经过「待验收」列（交给数字员工）时提示不对');
  assert.equal(await column('in_progress').getByTestId('drop-hint').count(), 0, '离开「进行中」后它的提示还在');

  const todo = await pointOf(page, column('todo'));
  await page.mouse.move(todo.x, todo.y, { steps: 12 });
  await page.waitForTimeout(200);
  assert.equal(await page.getByTestId('drop-hint').count(), 0, '没有交接的「待办」列也出了提示');

  await page.mouse.move(end.x, end.y, { steps: 12 });
  await runHint.waitFor();
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await runHint.waitFor({ state: 'detached' });
  await page.waitForTimeout(500);
  assert.equal((await getIssue(issue)).status, 'todo', 'Esc 取消的拖动改了任务状态');
  assert.equal((await api('GET', `/team/v1/issues/${issue.id}/runs`)).length, 0, 'Esc 取消的拖动开始了运行');
});

test(acc.case('D-1424', '看板：在列之间或列底的空白处按住左右拖 → 看板跟着横向平移；按在卡片上拖仍然是拖卡片（状态照改）'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { status: 'todo' });
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('看板');
  const scroller = page.locator('[data-board-scroller]');
  await page.locator(`[data-issue-id="${issue.id}"]`).waitFor();
  const scrollable = await scroller.evaluate((el) => el.scrollWidth - el.clientWidth);
  assert.ok(scrollable > 200, `看板窗口里放得下所有列（可滚动宽度只有 ${scrollable}px），平移没法验`);
  await scroller.evaluate((el) => { el.scrollLeft = 0; });

  const blank = await pointOf(page, column('todo'), { fy: 0.95 }); // 「待办」列只有一张卡片，列底是空白
  await page.mouse.move(blank.x, blank.y);
  await page.mouse.down();
  await page.waitForTimeout(250);
  await page.mouse.move(blank.x - 300, blank.y, { steps: 12 });
  await page.mouse.up();
  const moved = await scroller.evaluate((el) => el.scrollLeft);
  assert.ok(moved > 150, `在空白处向左拖 300px，看板只平移了 ${moved}px`);

  await scroller.evaluate((el) => { el.scrollLeft = 0; });
  await dragDrop(page, page.locator(`[data-issue-id="${issue.id}"]`), column('in_progress'));
  await until(async () => (await getIssue(issue)).status === 'in_progress', '拖卡片到「进行中」后状态没变');
});

test(acc.case('D-1425', '看板：把卡片拖到另一列松开后，卡片从头到尾都不会闪回原来的列（松开后 3 秒内，页面上「待办」列里从没再出现过这张卡片）'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { status: 'todo' });
  await createIssue(space, { status: 'in_progress' }); // 让「进行中」不是空列，落点更像真实操作
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('看板');
  const card = page.locator(`[data-issue-id="${issue.id}"]`);
  await card.waitFor();

  await dragHover(page, card, column('in_progress'));
  await column('in_progress').locator(`[data-issue-id="${issue.id}"]`).waitFor();
  // 松开之后盯着「待办」列：任何一次渲染里它又出现在那儿都算闪回
  await page.evaluate((id) => {
    window.__acc_flash = false;
    const check = () => {
      if (document.querySelector(`section[data-status="todo"] [data-issue-id="${id}"]`)) window.__acc_flash = true;
    };
    new MutationObserver(check).observe(document.body, { childList: true, subtree: true, attributes: true });
    window.__acc_flash_timer = setInterval(check, 16);
  }, issue.id);
  await page.mouse.up();
  await until(async () => (await getIssue(issue)).status === 'in_progress', '松开后任务状态没变');
  await page.waitForTimeout(3_000);
  const flashed = await page.evaluate(() => {
    clearInterval(window.__acc_flash_timer);
    return window.__acc_flash;
  });
  assert.equal(flashed, false, '松开后卡片又在「待办」列里出现过（闪回）');
  await column('in_progress').locator(`[data-issue-id="${issue.id}"]`).waitFor();
});

test(acc.case('D-1426', '设置·工作流编辑器：拖「待验收」那一步的抓手到「进行中」上面 → 步骤顺序立即变；保存后工作流里待验收排在进行中前面，固定的头尾列不能拖也不动'), async () => {
  const space = await createSpace();
  const flow = await api('POST', `/team/v1/spaces/${space.id}/workflows`, {
    body: { name: accName('flow'), steps: [{ status_key: 'in_progress' }, { status_key: 'in_review' }] },
  });
  await go(page, `#/settings?space=${space.id}&team=workflows&workflow=${flow.id}`);
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor();
  const grip = (name) => page.getByRole('button', { name: `调整「${name}」的顺序`, exact: true });
  const step = (name) => page.locator('li').filter({ has: grip(name) });
  await grip('待验收').waitFor();
  assert.equal(await grip('待办').count(), 0, '固定的「待办」列也有拖动抓手');
  assert.equal(await grip('已完成').count(), 0, '固定的「已完成」列也有拖动抓手');

  await dragDrop(page, grip('待验收'), step('进行中'));
  await until(async () => {
    const top = (await step('待验收').boundingBox())?.y ?? 0;
    return top > 0 && top < ((await step('进行中').boundingBox())?.y ?? 0);
  }, '拖完后「待验收」没有排到「进行中」上面');
  await press(page.getByRole('button', { name: '保存', exact: true }));
  const keys = async () => (await api('GET', `/team/v1/workflows/${flow.id}`)).steps.map((s) => s.status_key);
  await until(async () => {
    const k = await keys();
    return k.indexOf('in_review') >= 0 && k.indexOf('in_review') < k.indexOf('in_progress');
  }, '保存后工作流里待验收没排到进行中前面');
  const k = await keys();
  assert.equal(k[0], 'todo', '头列不是待办');
  assert.deepEqual(k.slice(-2), ['done', 'cancelled'], '尾列不是已完成、已取消');
});

test(acc.case('D-1427', '设置·工作流·状态库：同一分类里拖抓手改顺序 → 当场变且服务端已存；内置状态也能拖；刷新后顺序不变'), async () => {
  const space = await createSpace();
  const a = await api('POST', `/team/v1/spaces/${space.id}/statuses`, { body: { name: accName('stA'), category: 'started' } });
  const b = await api('POST', `/team/v1/spaces/${space.id}/statuses`, { body: { name: accName('stB'), category: 'started' } });
  const startedKeys = async () => (await api('GET', `/team/v1/spaces/${space.id}/statuses`)).filter((s) => s.category === 'started').map((s) => s.key);
  assert.deepEqual((await startedKeys()).slice(-2), [a.key, b.key]);

  await go(page, `#/settings?space=${space.id}&team=workflows`);
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor();
  const library = page.locator('#status-library');
  const row = (s) => library.locator(`li[data-status-key="${s.key}"]`);
  const grip = (s) => row(s).getByRole('button', { name: new RegExp('^拖动排序 ') });
  await row(b).waitFor();
  assert.ok((await library.getByRole('button', { name: /^拖动排序 / }).count()) > 2, '内置状态没有拖动抓手');

  const inLibrary = () => library.locator('li[data-status-key]').evaluateAll((els) => els.map((e) => e.getAttribute('data-status-key')));
  await dragDrop(page, grip(b), row(a));
  await until(async () => {
    const keys = await inLibrary();
    return keys.indexOf(b.key) >= 0 && keys.indexOf(b.key) < keys.indexOf(a.key);
  }, '拖完后状态库里 B 没排到 A 前面');
  await until(async () => {
    const keys = await startedKeys();
    return keys.indexOf(b.key) < keys.indexOf(a.key);
  }, '服务端的状态顺序没跟上');

  const first = (await startedKeys())[0]; // 再把 B 拖到这一分类最前（第一个是内置状态）
  await dragDrop(page, grip(b), library.locator(`li[data-status-key="${first}"]`));
  await until(async () => (await startedKeys())[0] === b.key, '把 B 拖到内置状态前面后，服务端分类里第一个不是 B');
  await go(page, `#/settings?space=${space.id}&team=workflows`);
  await row(b).waitFor();
  const keys = await inLibrary();
  assert.ok(keys.indexOf(b.key) < keys.indexOf(a.key), '刷新后状态库顺序变回去了');
});

test(acc.case('D-1428', '任务页视图下拉·管理视图：3 个个人视图拖第 3 个的抓手到第 1 个上面 → 当场变成 3、1、2；关掉重开、刷新都是这个顺序'), async () => {
  const space = await createSpace();
  const views = [];
  for (const n of ['1', '2', '3']) {
    views.push(await api('POST', `/team/v1/spaces/${space.id}/issue-views`, {
      body: { name: `acc-v${n}`, config: { scope: 'issues', mode: 'list' } },
    }));
  }
  const serverOrder = async () => (await api('GET', `/team/v1/spaces/${space.id}/issue-views`)).map((v) => v.name);
  await go(page, `#/team/${space.id}/issues`);
  const open = async () => {
    await page.getByRole('button', { name: /^视图：/ }).click();
    await press(page.getByRole('menuitem', { name: '管理视图…', exact: true }));
    const dialog = page.getByRole('dialog', { name: '管理视图' });
    await dialog.waitFor();
    return dialog;
  };
  const rowNames = (dialog) => dialog.locator('[data-view-id]').evaluateAll((els) => els.map((e) => e.querySelector('input')?.value));

  let dialog = await open();
  assert.deepEqual(await rowNames(dialog), ['acc-v1', 'acc-v2', 'acc-v3']);
  await dragDrop(page, dialog.getByRole('button', { name: '拖拽排序：acc-v3', exact: true }), dialog.locator(`[data-view-id="${views[0].id}"]`));
  await until(async () => (await rowNames(dialog)).join() === 'acc-v3,acc-v1,acc-v2', '拖完后管理视图里的顺序不是 3、1、2');
  await until(async () => (await serverOrder()).join() === 'acc-v3,acc-v1,acc-v2', '服务端视图顺序没跟上');

  await press(dialog.getByRole('button', { name: '关闭', exact: true }));
  await dialog.waitFor({ state: 'detached' });
  await go(page, `#/team/${space.id}/issues`);
  dialog = await open();
  assert.deepEqual(await rowNames(dialog), ['acc-v3', 'acc-v1', 'acc-v2'], '重开后顺序变回去了');
});

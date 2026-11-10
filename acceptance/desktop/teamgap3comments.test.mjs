// D-1261 候选按「任务 / 已取消」分段、带状态图标、无结果有提示。
// D-1262 子任务行直接改状态 / 负责人；D-1265 批量操作条里下拉预先打勾共同的取值。
// 输入法组词时回车不选候选由 mentionPicker.test.tsx 单测覆盖（驱动里没法可靠模拟输入法）。
// 团队空间、项目、任务经控制面对外接口准备，收尾删掉。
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

const composer = () => page.getByRole('textbox', { name: /^写评论/ });
const mentionList = () => page.getByRole('listbox', { name: '提及' });
const subSection = () => page.getByRole('region', { name: '子任务' });

/** 一个父任务带 n 条子任务（标题带 acc- 前缀，状态 todo），打开父任务并等子任务区出来 */
async function openParentWithChildren(space, n, extra = {}) {
  const parent = await createIssue(space, {});
  const kids = [];
  for (let i = 0; i < n; i += 1) kids.push(await createIssue(space, { status: 'todo', parent_id: parent.id, ...extra }));
  await openIssue(space, parent);
  await subSection().locator('[data-issue-id]').first().waitFor();
  return { parent, kids };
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

test(acc.case('D-1261', '@ 任务：候选分「任务」「已取消」两段，已取消的排最后、整行置灰，每个任务前有状态图标；搜不到时写「无结果」'), async () => {
  const space = await createSpace();
  const token = accName('tok').replace(/-/g, '');
  const live = await createIssue(space, { title: `${token} 进行中的`, status: 'todo' });
  const gone = await createIssue(space, { title: `${token} 取消的`, status: 'cancelled' });
  const host = await createIssue(space, {});
  await openIssue(space, host);

  await composer().pressSequentially(`acc 见 @${token}`);
  const list = mentionList();
  const options = list.getByRole('option');
  await until(async () => (await options.count()) === 2, '@ 候选里不是这两个任务');
  const names = await options.allInnerTexts();
  assert.ok(names[0].includes(live.title) && names[1].includes(gone.title), `已取消的任务没排在最后：${names.join(' | ')}`);
  await list.getByText('任务', { exact: true }).waitFor();
  await list.getByText('已取消', { exact: true }).first().waitFor();
  for (const o of await options.all()) assert.ok((await o.locator('svg').count()) > 0, '任务候选前没有状态图标');

  // 搜不到：写「无结果」，而不是整块弹层消失
  await composer().press('Control+a');
  await composer().press('Delete');
  await composer().pressSequentially(`@${accName('none')}`);
  await list.getByText('无结果', { exact: true }).waitFor();
});

test(acc.case('D-1262', '子任务行直接改状态、负责人：点行首状态图标选「进行中」、点行尾头像选自己，服务端立刻变；点标题仍进子任务'), async () => {
  const space = await createSpace();
  const { kids } = await openParentWithChildren(space, 1);
  const [kid] = kids;
  const row = subSection().locator(`[data-issue-id="${kid.id}"]`);

  await press(row.getByRole('button', { name: '状态', exact: true }));
  await press(page.getByRole('option', { name: '进行中', exact: true }));
  await until(async () => (await getIssue(kid)).status === 'in_progress', '子任务行上改状态后服务端没变成「进行中」');
  assert.match(page.url(), new RegExp(`/issues/(?!${kid.id})`), '改状态时页面跳去了子任务');

  await press(row.getByRole('button', { name: '负责人', exact: true }));
  await press(page.getByRole('listbox', { name: '负责人' }).getByRole('option').filter({ hasNotText: '无负责人' }).first());
  const saved = await until(async () => {
    const i = await getIssue(kid);
    return i.assignee_id === me.userId && i;
  }, '子任务行上改负责人后服务端没变成自己');
  assert.equal(saved.assignee_type, 'member');

  await press(row.locator('[data-issue-open]'));
  await page.waitForURL(new RegExp(`/issues/${kid.id}$`));
});

test(acc.case('D-1265', '任务页表格勾选两条优先级相同的任务 → 批量条的「优先级」下拉里这一档已打勾；再加勾一条别的优先级 → 没有任何一档打勾'), async () => {
  const space = await createSpace();
  const a = await createIssue(space, { priority: 'high' });
  const b = await createIssue(space, { priority: 'high' });
  const c = await createIssue(space, { priority: 'low' });
  await go(page, `#/team/${space.id}/issues`);
  await page.getByRole('button', { name: /^视图：/ }).click(); // radix 菜单用真实点击打开
  await press(page.getByRole('menuitemradio', { name: '表格', exact: true }));
  await page.getByRole('table', { name: '表格' }).waitFor();

  const bar = page.getByRole('toolbar', { name: '批量操作' });
  const check = (i) => page.getByRole('checkbox', { name: `选中 ${i.identifier}`, exact: true });
  const ticked = () => page.getByRole('option', { selected: true });
  await check(a).check();
  await check(b).check();
  await bar.getByText('已选 2 条').waitFor();
  await press(bar.getByRole('button', { name: '优先级', exact: true }));
  await page.getByRole('option', { name: '高', exact: true }).waitFor();
  assert.equal(await page.getByRole('option', { name: '高', exact: true }).getAttribute('aria-selected'), 'true', '两条都是「高」，下拉里「高」没打勾');
  assert.equal(await ticked().count(), 1, '下拉里不止一档打了勾');
  await page.keyboard.press('Escape');

  await check(c).check();
  await bar.getByText('已选 3 条').waitFor();
  await press(bar.getByRole('button', { name: '优先级', exact: true }));
  await page.getByRole('option', { name: '高', exact: true }).waitFor();
  assert.equal(await ticked().count(), 0, '优先级不一致时，下拉里不该有打勾的一档');
  await page.keyboard.press('Escape');
});

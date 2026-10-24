// Team · 任务依赖、重复与搜索：D-241 任务侧栏依赖 / 重复区；D-242 Ctrl+K 全局搜索。
// 团队空间和任务经控制面对外接口准备，收尾经接口删空间。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, press, test, USER } from './desktop.mjs';

let page;
const cleanups = [];

async function api(method, path, { token, body } = {}) {
  const res = await fetch(`${CP_URL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error(`${method} ${path} 失败: ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
  return json.result;
}

async function login() {
  const r = await api('POST', '/auth/login', { body: { username: USER, password: PASSWORD } });
  return String(r.node_token);
}

async function newSpace(token) {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`, { token }));
  return space;
}

before(async () => {
  ({ page } = await app());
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

async function until(pred, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await page.waitForTimeout(200);
  }
  assert.fail(label);
}

test(acc.case('D-241', '任务侧栏：添加「被阻塞」依赖、移除；标为重复后显示原任务，「不是重复」恢复'), async () => {
  const token = await login();
  const space = await newSpace(token);
  const mk = (title) => api('POST', `/team/v1/spaces/${space.id}/issues`, { token, body: { title } });
  const me = await mk(accName('me'));
  const blocker = await mk(accName('blocker'));
  const original = await mk(accName('original'));

  await go(page, `#/team/${space.id}/issues/${me.id}`);
  const deps = page.getByRole('region', { name: '依赖', exact: true });
  await deps.waitFor();
  await press(deps.getByRole('button', { name: '添加依赖', exact: true }));
  await press(page.getByRole('radio', { name: '被阻塞', exact: true }));
  await page.getByRole('textbox', { name: '按编号或标题搜索任务' }).fill(blocker.identifier);
  await press(page.getByRole('option', { name: new RegExp(blocker.title) }));
  await deps.getByTestId('deps-blocked_by').getByText(blocker.title).waitFor();
  const saved = await api('GET', `/team/v1/issues/${blocker.id}/dependencies`, { token });
  assert.deepEqual(saved.map((d) => [d.type, d.issue.id]), [['blocks', me.id]]);
  await deps.getByText(blocker.title).hover();
  await press(deps.getByRole('button', { name: `移除与 ${blocker.identifier} 的关系` }));
  await deps.getByText('没有依赖').waitFor();

  const dups = page.getByRole('region', { name: '重复', exact: true });
  await press(dups.getByRole('button', { name: '标为重复', exact: true }));
  await page.getByRole('textbox', { name: '按编号或标题搜索任务' }).fill(original.identifier);
  await press(page.getByRole('option', { name: new RegExp(original.title) }));
  const row = dups.getByTestId('duplicate-of');
  await row.getByText(original.title).waitFor();
  await until(async () => (await api('GET', `/team/v1/issues/${me.id}`, { token })).status === 'cancelled', '标为重复后任务没变成 cancelled');
  await press(row.getByRole('button', { name: '不是重复', exact: true }));
  await row.waitFor({ state: 'detached' });
  const back = await api('GET', `/team/v1/issues/${me.id}`, { token });
  assert.equal(back.status, 'todo');
  assert.equal(back.duplicate_of, null);
});

test(acc.case('D-242', 'Ctrl+K 搜索：任务、项目分组列出，已完成的排在后面，回车跳到选中的任务'), async () => {
  const token = await login();
  const space = await newSpace(token);
  const word = accName('find');
  const done = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token, body: { title: `${word} old`, status: 'done' } });
  const live = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token, body: { title: `${word} new` } });
  await api('POST', `/team/v1/spaces/${space.id}/projects`, { token, body: { title: `${word} project` } });

  await go(page, `#/team/${space.id}/issues`);
  await page.getByRole('button', { name: /^搜索/ }).waitFor();
  await page.keyboard.press('Control+K');
  const input = page.getByRole('combobox', { name: /搜索任务/ });
  await input.fill(word);
  const options = page.getByRole('option');
  await until(async () => (await options.count()) === 3, '搜索结果不是 2 个任务 + 1 个项目');
  const texts = await options.allInnerTexts();
  assert.ok(texts[0].includes(live.identifier), `第一条不是未完成的任务：${texts}`);
  assert.ok(texts[1].includes(`${word} project`), `第二条不是项目：${texts}`);
  assert.ok(texts[2].includes(done.identifier), `已完成的任务没排在最后：${texts}`);
  await page.getByText('已完成 / 已取消的任务').waitFor();
  await input.press('ArrowUp');
  await input.press('Enter');
  await until(async () => page.url().includes(`/issues/${done.id}`), '回车后没跳到选中的任务');
  await input.waitFor({ state: 'detached' });
});

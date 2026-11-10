// D-421 保存时别人刚改过 → 提示「已是第 N 版」、重新载入。
// 团队空间、数字员工、skill、任务经控制面对外接口准备，收尾经接口删团队空间（skill 随空间删）和数字员工的 AI 账号。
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

async function login() {
  const r = await api('POST', '/auth/login', { token: null, body: { username: USER, password: PASSWORD } });
  return { token: String(r.node_token), userId: String(r.user.id) };
}

async function createSpace() {
  const name = accName('skillver');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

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

before(async () => {
  ({ page } = await app());
  me = await login();
});
after(async () => {
  const errors = [];
  for (const fn of cleanups) {
    try { await fn(); } catch (error) { errors.push(error); }
  }
  try {
    if (page) await go(page, '#/cc-agent');
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾失败');
});

test(acc.case('D-421', '保存时别人刚改过：提示「已是第 N 版」，草稿不丢，可以重新载入'), async () => {
  const space = await createSpace();
  const skill = await api('POST', `/team/v1/spaces/${space.id}/skills`, { body: { name: accName('skill'), content: '# acc 原文' } });

  await go(page, `#/team/${space.id}/skills/${skill.id}`);
  await press(page.getByRole('radio', { name: '原文', exact: true }));
  const editor = page.getByRole('textbox', { name: 'SKILL.md', exact: true });
  await editor.fill('# acc 我的修改');
  await api('PUT', `/team/v1/skills/${skill.id}`, { body: { content: '# acc 别人的修改' } });
  await press(page.getByRole('button', { name: '保存', exact: true }).first());

  const banner = page.getByRole('alert').filter({ hasText: '别人刚改过这个 Skill，已是第 2 版' });
  await seen(banner, '没有提示别人刚改过');
  assert.equal((await api('GET', `/team/v1/skills/${skill.id}`)).content, '# acc 别人的修改', '别人的修改被盖掉了');
  assert.equal(await editor.inputValue(), '# acc 我的修改', '自己的草稿没了');

  await press(banner.getByRole('button', { name: '重新载入', exact: true }));
  await banner.waitFor({ state: 'detached' });
  await until(async () => (await editor.inputValue()) === '# acc 别人的修改', '重新载入后不是别人的内容');
});

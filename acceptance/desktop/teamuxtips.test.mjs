// Team · 交互细节对齐 Multica · 悬停提示（桌面）：D-1893 预览里「下一条」按钮的提示是 200ms 的提示框（带键帽），不是系统原生 title。
// D-1894（Solo 的提示仍是 500ms）在别的文件。团队空间、任务经控制面 /team/v1 对外接口准备，收尾删。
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

async function createSpace() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

const createIssue = (space, body = {}) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });

before(async () => {
  ({ page } = await app());
  const r = await api('POST', '/auth/login', { token: null, body: { username: USER, password: PASSWORD } });
  me = { token: String(r.node_token) };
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

const blur = () => page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());

async function chooseMode(name) {
  await page.getByRole('button', { name: /^视图：/ }).click(); // radix 菜单用真实点击打开
  await press(page.getByRole('menuitemradio', { name, exact: true }));
}

test(acc.case('D-1893', '任务列表里按空格打开预览，指针停在预览的「下一条」按钮上 → 0.4 秒内出现提示框（不是系统原生提示），里面有「下一条」和键帽「J」；这个按钮没有原生 title 属性'), async () => {
  const space = await createSpace();
  const first = await createIssue(space);
  await createIssue(space); // 要有第二条，「下一条」才点得动
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('列表');
  const row = page.locator(`[data-issue-id="${first.id}"]`);
  await row.waitFor();
  await blur();
  await row.hover();
  await page.keyboard.press('Space');
  const peek = page.getByRole('complementary', { name: '任务预览', exact: true });
  await peek.waitFor();
  const next = peek.getByRole('button', { name: '下一条', exact: true });
  await next.waitFor();
  assert.equal(await next.getAttribute('title'), null, '「下一条」按钮上还有原生 title 属性');

  const tip = page.locator('[data-radix-popper-content-wrapper]').filter({ hasText: '下一条' });
  assert.equal(await tip.count(), 0, '指针还没到按钮上，提示框就已经在了');
  await next.hover();
  await tip.first().waitFor({ state: 'visible', timeout: 400 }).catch(() => {
    throw new Error('指针停在「下一条」上 0.4 秒内没有出现提示框');
  });
  assert.ok(await page.locator('[role="tooltip"]').filter({ hasText: '下一条' }).count() > 0, '提示框不是 Radix tooltip（没有 role=tooltip）');
  assert.equal(await tip.first().locator('kbd').innerText(), 'J', '提示框里没有键帽「J」');
});

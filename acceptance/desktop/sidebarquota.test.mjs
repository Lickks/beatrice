// 侧栏全局额度入口：不在任何会话里也能看账号额度（D-1911）。
// 只读额度、不改账号设置；Team 那一半临时建一个 acc- 团队空间，收尾删掉。
import assert from 'node:assert/strict';
import { CP_URL, PASSWORD, USER, acc, accName, admin, after, app, before, detach, go, test } from './desktop.mjs';

let page;
let token;
const cleanups = [];

async function api(method, path, body) {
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
  token = String((await api('POST', '/auth/login', { username: USER, password: PASSWORD })).node_token);
});

after(async () => {
  try {
    for (const fn of cleanups.reverse()) await fn();
  } finally {
    await detach();
  }
});

/** 点开侧栏额度入口，核对卡片分段，再关掉。 */
async function checkQuotaCard(where) {
  const entry = page.getByTestId('sidebar-quota-entry');
  await entry.waitFor({ timeout: 15_000 });
  assert.match(await entry.innerText(), /额度/, `${where}：侧栏入口没写「额度」`);

  await entry.click();
  const card = page.getByTestId('quota-hover-card');
  await card.waitFor({ timeout: 10_000 });
  const text = await card.innerText();
  assert.match(text, /账号额度/, `${where}：卡片没有「账号额度」标题`);
  const sections = card.getByTestId('quota-account-section');
  assert.equal(await sections.count(), 2, `${where}：卡片里应有 Claude、Codex 两段`);
  for (const [i, name] of [[0, 'Claude'], [1, 'Codex']]) {
    const section = sections.nth(i);
    const body = await section.innerText();
    assert.match(body, new RegExp(`^${name}`), `${where}：第 ${i + 1} 段不是 ${name}：${body}`);
    // 每段要么有进度条，要么写明没有订阅余量 / 等待数据，不能是空的。
    const bars = await section.getByTestId('quota-window').count();
    assert.ok(bars > 0 || /没有订阅余量|等待配额数据/.test(body), `${where}：${name} 段既没进度条也没说明：${body}`);
  }
  const me = ((await admin('admin_token_quota_list')).operators ?? []).find((r) => r.username === USER);
  if (me?.token_quota_limit) assert.match(text, /我的额度/, `${where}：账号设了个人额度，卡片里却没有「我的额度」`);
  assert.doesNotMatch(text, /本任务|最近一轮/, `${where}：全局额度卡不该带会话用量`);
  await page.keyboard.press('Escape');
  await card.waitFor({ state: 'hidden', timeout: 5_000 });
}

test(acc.case('D-1911', '没发消息的新建任务页和团队空间任务页，侧栏底部都能点开账号额度卡 [双]'), async () => {
  await go(page, '#/cc-agent/new');
  await checkQuotaCard('新建任务页');

  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { name, slug: name });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  await go(page, `#/team/${space.id}/issues`);
  await checkQuotaCard('团队空间任务页');
});

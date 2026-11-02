// 侧栏全局额度入口：不在任何会话里也能看账号额度（D-1911）。
// 只读额度、不改账号设置；Team 那一半临时建一个 acc- 团队空间，收尾删掉。
// 现在没订阅的引擎整段不出现：lab 两个引擎都走网关，卡片里只该有「我的额度」，
// Claude / Codex 连标题都不该有，也不该退化成「没有订阅余量」这类提示。
import assert from 'node:assert/strict';
import { CP_URL, PASSWORD, USER, acc, accName, admin, after, app, before, detach, go, test } from './desktop.mjs';

let page;
let token;
/** 跑之前这个账号的个人额度上限，收尾按原值放回。 */
let originalLimit = null;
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
  assert.match(text, /我的额度/, `${where}：账号设了个人额度，卡片里却没有「我的额度」`);
  // lab 两个引擎都走网关、没有订阅窗口：整段不出现，连标题和提示语都不留。
  assert.equal(
    await card.getByTestId('quota-account-section').count(),
    0,
    `${where}：网关模式下不该有引擎订阅段`,
  );
  assert.doesNotMatch(text, /Claude|Codex/, `${where}：没有订阅的引擎不该出现在卡片里：${text}`);
  assert.doesNotMatch(text, /没有订阅余量|等待配额/, `${where}：不该退回「没有订阅余量」这类提示：${text}`);
  assert.doesNotMatch(text, /本任务|最近一轮/, `${where}：全局额度卡不该带会话用量`);
  await page.keyboard.press('Escape');
  await card.waitFor({ state: 'hidden', timeout: 5_000 });
}

test(acc.case('D-1911', '没发消息的新建任务页和团队空间任务页，侧栏底部都能点开账号额度卡 [双]'), async () => {
  const me = ((await admin('admin_token_quota_list')).operators ?? []).find((r) => r.username === USER);
  assert.ok(me, `额度列表里找不到 ${USER}`);
  // 一段都没有时入口整行不出现，所以先把个人额度打开，收尾（含失败）按原值放回。
  originalLimit = me.token_quota_5h ?? null;
  if (!me.token_quota_limit) {
    await admin('admin_operator_node_quota_set', { user_id: me.user_id, token_quota_5h: 1_000_000 });
    cleanups.push(() => admin('admin_operator_node_quota_set', { user_id: me.user_id, token_quota_5h: originalLimit }));
  }

  await go(page, '#/cc-agent/new');
  await checkQuotaCard('新建任务页');

  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { name, slug: name });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  await go(page, `#/team/${space.id}/issues`);
  await checkQuotaCard('团队空间任务页');
});

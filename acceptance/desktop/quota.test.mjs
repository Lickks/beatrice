// 个人额度用完后的提示：D-93 已有会话问过一轮后额度用完，再发一条 → 消息流里出现额度用完的提示，
// 不再静默没反应 [双][A]。
// 额度临时调成 1 只动 lab 上公用号自己的个人上限，收尾按原值恢复（NULL = 跟随全局默认）。
import assert from 'node:assert/strict';
import {
  USER, acc, admin, after, app, before, chooseEngine, chooseModel, deleteSession, detach,
  ensureFixtureProject, openNewDraftForProject, sendChatMessage, test, waitSessionIdle,
} from './desktop.mjs';

const CLAUDE_FAST_MODEL = 'glm-5.3-flash';
const HINT = /本档 token 额度已用完/;
let page;
let WS;
let me;
const created = [];
// 一条用例要问一轮模型、再等用量记账，默认 3 分钟不够。
const slow = { timeout: 360_000 };

async function myQuotaRow() {
  const { operators } = await admin('admin_token_quota_list');
  const row = (operators ?? []).find((r) => r.username === USER);
  assert.ok(row, `额度列表里找不到 ${USER}`);
  return row;
}

before(async () => {
  ({ page } = await app());
  WS = await ensureFixtureProject(page);
  me = await myQuotaRow();
});

after(async () => {
  try {
    for (const id of created) await deleteSession(page, id).catch(() => {});
  } finally {
    await detach();
  }
});

/** 本轮用量记账后把个人上限压到 1，fn 跑完恢复原值。 */
async function withQuotaExhausted(fn) {
  await admin('admin_operator_node_quota_set', { user_id: me.user_id, token_quota_5h: 1 });
  try {
    // 上一轮的用量由桌面在轮次结束后异步上报，等节点确实记到超额再发。
    const deadline = Date.now() + 60_000;
    for (;;) {
      const row = await myQuotaRow();
      if (row.token_quota_limit === 1 && row.token_quota_used >= 1) break;
      assert.ok(Date.now() < deadline, `额度没进超额状态：${JSON.stringify(row)}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
    return await fn();
  } finally {
    await admin('admin_operator_node_quota_set', { user_id: me.user_id, token_quota_5h: me.token_quota_5h ?? null });
  }
}

async function exhaustedSendShowsHint(engine) {
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, engine);
  if (engine === 'Claude') await chooseModel(page, CLAUDE_FAST_MODEL);
  await sendChatMessage(page, 'acc：请只回复 OK，不要调用工具。');
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  await page.locator('.msg-stream-items').getByText('OK', { exact: true }).first().waitFor({ timeout: 180_000 });
  await waitSessionIdle(page, id);

  await withQuotaExhausted(async () => {
    await sendChatMessage(page, 'acc：额度用完后的这一条');
    const hint = page.getByText(HINT).first();
    await hint.waitFor({ timeout: 60_000 });
    const text = await hint.innerText();
    assert.doesNotMatch(text, /QUOTA_EXCEEDED|turn\/start failed|REMOTE_DAEMON_CLOSED/, `提示里不该带内部码：${text}`);
    await waitSessionIdle(page, id, 30_000);
    await page.getByRole('button', { name: '发送消息', exact: true }).waitFor({ timeout: 10_000 });
  });
}

test(acc.case('D-93', 'Claude 会话额度用完后再发一条，消息流里出现额度用完的提示'), slow, async () => {
  await exhaustedSendShowsHint('Claude');
});

test(acc.case('D-93', 'Codex 会话额度用完后再发一条，消息流里出现额度用完的提示'), slow, async () => {
  await exhaustedSendShowsHint('Codex');
});

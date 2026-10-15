// 异步提问：D-87 agent 用异步提问问一个问题后接着干活 → 聊天里出现提问卡、agent 不停；回答后同一轮里收到答复并用上 [A]。
// 只验 Claude：Codex 的异步提问依赖 codex 0.159 的原生协议，本仓钉在 0.158.0，原因见用例清单。
import assert from 'node:assert/strict';
import {
  acc, accName, after, app, before, chooseEngine, currentEngine, deleteSession, detach, ensureFixtureProject,
  openNewDraftForProject, sendChatMessage, sessionRow, test, waitSessionIdle,
} from './desktop.mjs';

let page;
let WS;
let originalEngine;
const created = [];

before(async () => {
  ({ page } = await app());
  WS = await ensureFixtureProject(page);
  await openNewDraftForProject(page, WS);
  originalEngine = await currentEngine(page);
});

after(async () => {
  try {
    for (const id of created) await deleteSession(page, id).catch(() => {});
    await openNewDraftForProject(page, WS).catch(() => {});
    if (originalEngine) await chooseEngine(page, originalEngine).catch(() => {});
  } finally {
    await detach();
  }
});

const stream = () => page.locator('.msg-stream-items');

test(acc.case('D-87', '异步提问出卡后 agent 不停，回答在同一轮里送回并被用上（Claude）'), async () => {
  const question = `acc 选哪个代号`;
  const pick = accName('pick').toUpperCase();
  const other = accName('other').toUpperCase();
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, 'Claude');
  await sendChatMessage(page,
    `请先调用 beatrice_helper 的 ask_user_question_async 工具问我一个问题「${question}」，`
    + `给两个选项 ${pick} 和 ${other}。调用后不要等我回答，立刻用命令行执行 sleep 60。`
    + 'sleep 结束后只回复我选中的那个代号；如果到那时还没收到我的回答，就只回复 NONE。');
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);

  // 提问卡出现时 agent 仍在跑（异步提问不阻塞这一轮）。
  const option = page.getByRole('button', { name: new RegExp(pick) }).first();
  await option.waitFor({ timeout: 120_000 });
  await page.getByText(question).first().waitFor();
  assert.ok(await sessionRow(page, id).getByRole('img', { name: '运行中' }).isVisible(),
    '提问卡出现时 agent 应仍在运行，没有停下等回答');

  await option.click();
  const submit = page.getByRole('button', { name: '提交', exact: true });
  if (await submit.isVisible().catch(() => false)) await submit.click();

  // 回答后这一轮还在跑（sleep 没结束），答复作为同一轮的输入送达，最后的回复用上了它。
  assert.ok(await sessionRow(page, id).getByRole('img', { name: '运行中' }).isVisible(),
    '回答后不应另起一轮：原来这一轮应仍在运行');
  await waitSessionIdle(page, id, 240_000);
  const finalReply = (await stream().locator(':scope > *').last().innerText()).trim();
  assert.ok(finalReply.includes(pick), `最后的回复应是选中的代号 ${pick}，实际：${finalReply.slice(0, 200)}`);
  assert.ok(!finalReply.includes('NONE'), 'agent 应在同一轮里收到答复，而不是回复 NONE');
  assert.ok(!finalReply.includes(other), 'agent 用的应是选中的代号');
});

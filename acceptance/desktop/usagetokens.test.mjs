// 用量默认按 token 显示：D-2121 回复底栏的用量格和右下角 chip 的本任务段写 token，不写金额 [双]。
import assert from 'node:assert/strict';
import {
  acc, after, app, before, chooseEngine, chooseModel, currentEngine, deleteSession, detach,
  ensureFixtureProject, openNewDraftForProject, sendChatMessage, test, waitSessionIdle,
} from './desktop.mjs';

/** 两个引擎的模型目录里都有、出字快的模型。 */
const FAST_MODEL = 'glm-5.3-flash';
const TOKENS = /^\d+(\.\d)?[kMB]? tokens$/;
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
  const errors = [];
  for (const id of created) await deleteSession(page, id).catch((e) => errors.push(e));
  try {
    await openNewDraftForProject(page, WS);
    if (originalEngine) await chooseEngine(page, originalEngine);
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾删会话失败');
});

for (const engine of ['Claude', 'Codex']) {
  test(acc.case('D-2121', `回复底栏和右下角 chip 的本任务段默认写 token，不写金额（${engine}）`), async () => {
    await openNewDraftForProject(page, WS);
    await chooseEngine(page, engine);
    await chooseModel(page, FAST_MODEL);
    const a = 1000 + Math.floor(Math.random() * 8000);
    const b = 1000 + Math.floor(Math.random() * 8000);
    await sendChatMessage(page, `请计算 ${a} 加 ${b}，只回复结果数字，不要任何其他内容。`);
    await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
    const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
    created.push(id);
    const answer = page.locator('.msg-stream-items').getByText(String(a + b), { exact: true }).first();
    await answer.waitFor({ timeout: 120_000 });
    await waitSessionIdle(page, id);

    // 用量在 turn 结束时落库，底栏那一格随后才出现。
    await answer.hover();
    const usage = page.locator('.msg-stream-items').getByText(TOKENS).last();
    await usage.waitFor({ timeout: 30_000 });
    assert.match((await usage.innerText()).trim(), TOKENS);
    assert.equal(await page.locator('.msg-stream-items').getByText(/^[¥$]\d/).count(), 0, '回复底栏还在显示金额');

    const chip = page.getByRole('button', { name: /^(打开 .+|用量明细)$/ }).last();
    await chip.getByText(/本任务 \d+(\.\d)?[kMB]? tokens/).waitFor({ timeout: 30_000 });
    assert.doesNotMatch(await chip.innerText(), /本任务 [¥$]/, 'chip 的本任务段还在显示金额');
  });
}

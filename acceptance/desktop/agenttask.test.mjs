// 任务卡：D-45 聊天里的子 Agent 卡点击整卡打开右栏子代理页 [双]。
import assert from 'node:assert/strict';
import {
  WEEKLY, acc, after, app, before, chooseEngine, chooseModel, currentEngine, deleteSession, detach,
  ensureFixtureProject, openNewDraftForProject, sendChatMessage, test, waitSessionIdle,
} from './desktop.mjs';

const FAST_MODEL = 'glm-5.3-flash';
const weekly = { skip: !WEEKLY && '每周档' };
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

for (const engine of ['Claude', 'Codex']) {
  test(acc.case('D-45', `点击子 Agent 卡打开右栏子代理页（${engine} · AWB 项目）`), weekly, async () => {
    await openNewDraftForProject(page, WS);
    await chooseEngine(page, engine);
    await chooseModel(page, FAST_MODEL);
    await sendChatMessage(page, '请启动一个子 Agent（subagent），交给它的任务是：只回复 OK。等它结束后你只回复「完成」，不要做别的事。');
    await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
    const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
    created.push(id);

    const stream = page.locator('.msg-stream-items');
    const card = stream.locator('button[data-agent-task-open-panel="true"]').first();
    await card.waitFor({ timeout: 120_000 });
    await waitSessionIdle(page, id);

    // 卡片上没有展开箭头和单独的面板按钮：整卡就是入口。
    const shell = card.locator('xpath=ancestor::div[contains(@class,"rounded-[12px]")][1]');
    assert.equal(await shell.locator('[aria-expanded]').count(), 0, '卡片不应再有展开 / 折叠');
    assert.equal(await shell.locator('button').count(), 1, '结束后的卡片上只剩整卡这一个按钮');

    const title = (await card.locator('span.text-14').first().innerText()).trim();
    await card.click();
    const detail = page.locator('[data-subagent-detail-mode]').filter({ visible: true }).first();
    await detail.waitFor({ timeout: 20_000 });
    await detail.getByText(title, { exact: false }).first().waitFor({ timeout: 20_000 });
  });
}

// 状态栏上下文圆环：D-53 Codex 会话问完一轮后，hover 卡片里的「平均缓存命中率」显示百分比而不是「暂无」[A]；
// D-1804 Claude 会话选 1M 窗口模型后，卡片里的总量显示 Server 目录的 1M 而不是 SDK 默认的 200K。
import assert from 'node:assert/strict';
import {
  acc, after, app, before, chooseEngine, chooseModel, closeMenus, currentEngine, deleteSession, detach,
  ensureFixtureProject, node, openNewDraftForProject, sendChatMessage, test, waitSessionIdle,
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
    for (const id of created) await deleteSession(page, id);
    await openNewDraftForProject(page, WS);
    if (originalEngine) await chooseEngine(page, originalEngine);
  } finally {
    await detach();
  }
});

test(acc.case('D-53', 'Codex 会话问完一轮后，上下文圆环卡片里的平均缓存命中率显示百分比'), async () => {
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, 'Codex');
  await sendChatMessage(page, 'acc：请只回复 OK，不要调用工具。');
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  await waitSessionIdle(page, id);

  await closeMenus(page);
  await page.getByRole('status', { name: /^上下文 / }).hover();
  const card = page.getByTestId('context-capacity-hover');
  await card.waitFor({ timeout: 10_000 });
  const row = card.locator('div').filter({ hasText: /^平均缓存命中率/ }).last();
  const value = (await row.locator('span').last().textContent())?.trim();
  assert.match(value ?? '', /^\d+(\.\d)?%$/, `平均缓存命中率应显示百分比，实际为「${value}」`);
});

test(acc.case('D-1804', 'Claude 会话选 1M 窗口模型问完一轮后，上下文圆环卡片里的总量显示 1M'), async () => {
  const n = await node();
  const models = (await n.must('agent_capabilities', { agent: 'claude-code' })).availableModels ?? [];
  const window = (m) => m.contextWindow ?? m.context_window ?? 0;
  const pick = models.find((m) => m.id === 'claude-sonnet-5-5' && window(m) >= 1_000_000)
    ?? models.find((m) => String(m.id).startsWith('claude-') && window(m) >= 1_000_000);
  assert.ok(pick, `Claude 目录里没有窗口 ≥1M 的模型，实际：${models.map((m) => `${m.id}:${window(m)}`).join(', ')}`);

  await openNewDraftForProject(page, WS);
  await chooseEngine(page, 'Claude');
  await chooseModel(page, pick.displayName || pick.id);
  await sendChatMessage(page, 'acc：请只回复 OK，不要调用工具。');
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  await waitSessionIdle(page, id);

  await closeMenus(page);
  await page.getByRole('status', { name: /^上下文 / }).hover();
  const card = page.getByTestId('context-capacity-hover');
  await card.waitFor({ timeout: 10_000 });
  const header = (await card.locator('span').nth(1).textContent())?.trim();
  assert.match(header ?? '', /\/ 1M \(/, `卡片总量应为 1M，实际为「${header}」`);
});

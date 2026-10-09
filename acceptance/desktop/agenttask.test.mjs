// 任务卡：D-45 聊天里的子 Agent 卡点击整卡打开右栏子代理页 [双]；
// D-46 前台命令不出「后台命令」卡，点后台命令卡打开命令详情（只验 Claude）。
// D-55 Codex 子 Agent 的用量也记到 Server（扣个人额度）。
import assert from 'node:assert/strict';
import {
  WEEKLY, acc, after, app, before, chooseEngine, chooseModel, currentEngine, deleteSession, detach,
  ensureFixtureProject, openNewDraftForProject, sendChatMessage, test, waitSessionIdle,
} from './desktop.mjs';
import { node } from './desktop.mjs';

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

test(acc.case('D-46', '前台命令不出后台命令卡，点后台命令卡打开命令详情（Claude · AWB 项目）'), weekly, async () => {
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, 'Claude');
  await chooseModel(page, FAST_MODEL);
  // 只能一行：输入框里回车就是发送，换行会把指令拆成几条消息。
  await sendChatMessage(page, [
    '按顺序做两件事，不要做别的：',
    '1. 用 Bash 工具在前台执行 `sleep 70 && echo acc-fg-done`，参数 timeout 设为 300000，不要设置 run_in_background；',
    '2. 它结束后，用 Bash 工具、设置 run_in_background 为 true，执行 `sleep 300 && echo acc-bg-done`。启动后立刻只回复「完成」，不要等它结束。',
  ].join(' '));
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);

  const stream = page.locator('.msg-stream-items');
  const cards = stream.locator('button[data-agent-task-open-panel="true"]');
  // 前台命令要跑 70 秒：发出后的头 60 秒里聊天流不该冒出任何任务卡。
  const fgCard = await cards.first().waitFor({ timeout: 60_000 }).then(() => true, () => false);
  assert.equal(fgCard, false, '前台命令运行中不应出现「后台命令」卡');

  // 后台命令：出卡，点击整卡 → 右栏是这条命令的详情。
  const card = cards.first();
  await card.waitFor({ timeout: 180_000 });
  await card.click();
  await page.waitForFunction(() => [...document.querySelectorAll('pre')].some((el) =>
    !el.closest('.msg-stream-items') && el.offsetParent !== null && el.textContent.includes('acc-bg-done')),
  null, { timeout: 20_000 });
  assert.equal(await page.getByText('暂无进度详情').filter({ visible: true }).count(), 0, '不应打开空的 Workflow 页');
});

/** Server 上本账号今天的 token 总量（额度与用量页同一口径）。 */
async function todayTokens(n) {
  const { daily = [] } = await n.must('operator_usage', { days: 1, slim: true });
  return daily.reduce((a, d) => a + (d.input_tokens ?? 0) + (d.output_tokens ?? 0)
    + (d.cache_read_tokens ?? 0) + (d.cache_creation_tokens ?? 0), 0);
}

/** 卡片上「12.3k tokens」这类紧凑写法的下界。 */
function cardTokensLowerBound(text) {
  const m = text.match(/([\d.]+)\s*([kKmM]?)\s*tokens/);
  if (!m) return null;
  const mult = { k: 1e3, K: 1e3, m: 1e6, M: 1e6 }[m[2]] ?? 1;
  return mult === 1 ? Number(m[1]) : (Number(m[1]) - 0.05) * mult;
}

test(acc.case('D-55', 'Codex 子 Agent 的用量也记到 Server（AWB 项目）'), weekly, async () => {
  const n = await node();
  const before = await todayTokens(n);
  await openNewDraftForProject(page, WS);
  // 不指定模型：lab 的 Codex 可能在网关或订阅模式，两边目录不同，用默认模型。
  await chooseEngine(page, 'Codex');
  // 子 Agent 多跑几次模型调用、主线程只派活和收尾，修复前少记的那部分才看得出来。
  await sendChatMessage(page, '请启动一个子 Agent（subagent），交给它的任务是：依次执行 6 条 shell 命令 `echo 1` 到 `echo 6`，每条单独执行一次，全部执行完再回复 OK。等它结束后你只回复「完成」，不要做别的事。');
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);

  const card = page.locator('.msg-stream-items button[data-agent-task-open-panel="true"]').first();
  await card.waitFor({ timeout: 120_000 });
  await waitSessionIdle(page, id, 300_000);
  const subagentTokens = cardTokensLowerBound(await card.innerText());
  assert.ok(subagentTokens > 0, `子 Agent 卡上应显示 token 数：${await card.innerText()}`);

  // 上报是这一轮收尾后异步发的，给它一点时间落库。
  let grown = 0;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && grown < subagentTokens) {
    grown = (await todayTokens(n)) - before;
    if (grown < subagentTokens) await page.waitForTimeout(2_000);
  }
  assert.ok(grown >= subagentTokens, `Server 用量只增长了 ${grown}，少于子 Agent 卡上的 ${subagentTokens} tokens`);
});

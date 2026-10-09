// 任务卡：D-45 聊天里的子 Agent 卡点击整卡打开右栏子代理页 [双]；
// D-46 前台命令不出「后台命令」卡，点后台命令卡打开命令详情（只验 Claude）。
// D-55 Codex 子 Agent 的用量也记到 Server（扣个人额度）。
import assert from 'node:assert/strict';
import {
  WEEKLY, acc, after, app, before, chooseEngine, chooseModel, currentEngine, deleteSession, detach,
  ensureFixtureProject, openNewDraftForProject, sendChatMessage, test, waitSessionIdle,
} from './desktop.mjs';
import { admin } from './desktop.mjs';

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

/** 这个桌面会话在 Server 上记的用量行（Server 会话的标题就是桌面会话 id）。 */
async function serverUsageRows(desktopSessionId) {
  const { sessions = [] } = await admin('admin_operator_node_session_list', { name: 'marcus' });
  const sess = sessions.find((s) => s.title === desktopSessionId);
  if (!sess) return [];
  const { recent_turns: turns = [] } = await admin('admin_operator_node_usage', { name: 'marcus', days: 1 });
  return turns.filter((t) => t.session_id === sess.id);
}

test(acc.case('D-55', 'Codex 子 Agent 的用量也记到 Server（AWB 项目）'), weekly, async () => {
  await openNewDraftForProject(page, WS);
  // 不指定模型：lab 的 Codex 可能在网关或订阅模式，两边目录不同，用默认模型。
  await chooseEngine(page, 'Codex');
  await sendChatMessage(page, '请启动一个子 Agent（subagent），交给它的任务是：依次执行 6 条 shell 命令 `echo 1` 到 `echo 6`，每条单独执行一次，全部执行完再回复 OK。等它结束后你只回复「完成」，不要做别的事。');
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  await waitSessionIdle(page, id, 300_000);

  // 一轮只有一次 turn：主线程一笔，子 Agent 按模型另记一笔。上报在收尾后异步发出。
  let rows = [];
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && rows.length < 2) {
    rows = await serverUsageRows(id);
    if (rows.length < 2) await page.waitForTimeout(2_000);
  }
  assert.ok(rows.length >= 2, `Server 上这一轮只有 ${rows.length} 笔用量，子 Agent 的那笔没记上：${JSON.stringify(rows)}`);
});

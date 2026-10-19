// 发送后的状态行：D-100 用户气泡一出现，输入框上方的「正在处理，<用户名>」就跟着出现，
// 不再等 agent 真正起跑才亮 [双][A/S]。新会话首条、会话内第二条各量一次。
import assert from 'node:assert/strict';
import {
  USER, acc, after, app, before, chooseEngine, chooseModel, currentEngine, deleteSession, detach,
  ensureFixtureProject, ensureFixtureSshProject, openNewDraftForProject, sendChatMessage, test,
  waitSessionIdle,
} from './desktop.mjs';

const FAST_MODEL = 'glm-5.3-flash';
/** 状态行与气泡出现的最大间隔。之前要等 main 侧派发前准备走完，隔一两秒。 */
const MAX_GAP_MS = 100;
const STATUS_TEXT = `正在处理，${USER}`;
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

function question() {
  const a = 1000 + Math.floor(Math.random() * 8000);
  const b = 1000 + Math.floor(Math.random() * 8000);
  return { text: `acc-sendstatus 请计算 ${a} 加 ${b}，只回复结果数字，不要调用工具。`, answer: String(a + b) };
}

/**
 * 在页面里逐帧记录：输入框以外第一次出现这条用户消息的时刻，以及状态行文字第一次出现的时刻。
 * 页面是单页应用，新会话首条发出后的跳转不会打断这个循环。
 */
async function watchSend(bubbleText) {
  await page.evaluate(({ bubble, status }) => {
    const seen = { bubbleAt: null, statusAt: null };
    window.__accSendStatus = seen;
    const xpath = `//*[not(ancestor-or-self::*[@contenteditable="true"])][normalize-space(text())=${JSON.stringify(bubble)}]`;
    const tick = () => {
      const now = performance.now();
      if (seen.bubbleAt === null
        && document.evaluate(xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue) {
        seen.bubbleAt = now;
      }
      if (seen.statusAt === null && document.body.innerText.includes(status)) seen.statusAt = now;
      if (seen.bubbleAt === null || seen.statusAt === null) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, { bubble: bubbleText, status: STATUS_TEXT });
}

async function assertStatusFollowsBubble(label) {
  await page.waitForFunction(() => {
    const seen = window.__accSendStatus;
    return seen && seen.bubbleAt !== null && seen.statusAt !== null;
  }, null, { timeout: 60_000 });
  const { bubbleAt, statusAt } = await page.evaluate(() => window.__accSendStatus);
  const gap = Math.round(statusAt - bubbleAt);
  assert.ok(gap <= MAX_GAP_MS, `${label}：状态行比用户气泡晚了 ${gap}ms（应不超过 ${MAX_GAP_MS}ms）`);
}

async function runCase(engine, project, draft) {
  await openNewDraftForProject(page, project, draft);
  await chooseEngine(page, engine);
  await chooseModel(page, FAST_MODEL);
  // 上一个用例的状态行要先退场，否则会被当成这次的。
  await page.getByText(STATUS_TEXT).first().waitFor({ state: 'detached', timeout: 15_000 });

  const first = question();
  await watchSend(first.text);
  await sendChatMessage(page, first.text);
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  await assertStatusFollowsBubble('新会话首条');
  await page.getByText(first.answer).first().waitFor({ timeout: 120_000 });
  await waitSessionIdle(page, id);
  await page.getByText(STATUS_TEXT).first().waitFor({ state: 'detached', timeout: 15_000 });

  const second = question();
  await watchSend(second.text);
  await sendChatMessage(page, second.text);
  await assertStatusFollowsBubble('会话内第二条');
  await page.getByText(second.answer).first().waitFor({ timeout: 120_000 });
  await waitSessionIdle(page, id);
}

for (const engine of ['Claude', 'Codex']) {
  test(acc.case('D-100', `用户气泡出现时状态行同时出现（${engine} · AWB 项目）`), async () => {
    await runCase(engine, WS, {});
  });

  test(acc.case('D-100', `用户气泡出现时状态行同时出现（${engine} · SSH 项目）`), async () => {
    await runCase(engine, await ensureFixtureSshProject(page), { worktree: null });
  });
}

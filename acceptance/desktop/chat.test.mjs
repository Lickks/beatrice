// 聊天：D-09 发消息 → 出现用户气泡，随后流式出现回复 [双]（SSH 项目的一半在夜间档）。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  NIGHTLY, acc, app, chooseEngine, chooseModel, currentEngine, deleteSession, detach, ensureFixtureProject,
  openNewDraftForProject, sendChatMessage, sessionRow, waitSessionIdle,
} from './desktop.mjs';

/** 两个引擎的模型目录里都有、出字快的模型。 */
const FAST_MODEL = 'glm-5.3-flash';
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
  for (const id of created) await deleteSession(page, id).catch(() => {});
  await openNewDraftForProject(page, WS).catch(() => {});
  if (originalEngine) await chooseEngine(page, originalEngine).catch(() => {});
  await detach();
});

/** 一道随机加法：答案不在提问里出现，页面上出现答案只能是模型真回复了。 */
function question() {
  const a = 1000 + Math.floor(Math.random() * 8000);
  const b = 1000 + Math.floor(Math.random() * 8000);
  return { text: `请计算 ${a} 加 ${b}，只回复结果数字，不要任何其他内容。`, answer: String(a + b) };
}

async function askInNewSession(engine) {
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, engine);
  await chooseModel(page, FAST_MODEL);
  const q = question();
  await sendChatMessage(page, q.text);
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  return { id, q };
}

for (const engine of ['Claude', 'Codex']) {
  test(acc.case('D-09', `发消息后出现用户气泡和流式回复（${engine} · AWB 项目）`), async () => {
    const { id, q } = await askInNewSession(engine);
    await page.getByText(q.text, { exact: true }).first().waitFor();
    await page.getByText(q.answer).first().waitFor({ timeout: 120_000 });
    await waitSessionIdle(page, id);
    assert.equal(await sessionRow(page, id).count(), 1, '会话应出现在侧栏');
  });
}

test(acc.case('D-09', '发消息后出现流式回复（SSH 项目，双引擎）'), { skip: !NIGHTLY && '夜间档' }, async () => {
  assert.fail('SSH 项目的一半：需要侧栏里有 SSH 测试项目，受「新建 SSH 项目不出现在侧栏」问题阻塞，待补');
});

// 辅助对话保存到左侧栏：D-1999 辅助对话发过一条后点「保存到左侧栏」→ 关掉页签，
// 左侧栏仍有这条任务，点开历史还在。
//
// 起因（2026-11-04 用户提）：辅助对话默认不进左侧栏，页签一关就再也找不到了。
import assert from 'node:assert/strict';
import {
  acc, after, app, before, chooseModel, deleteSession, detach, ensureFixtureProject,
  expandRightPanel, openNewDraftForProject, press, sendChatMessage, sessionRow, test,
  waitSessionIdle,
} from './desktop.mjs';

const FAST_MODEL = 'glm-5.3-flash';
let page;
let WS;
const created = [];
let sideChatId = null;

before(async () => {
  ({ page } = await app());
  WS = await ensureFixtureProject(page);
});

after(async () => {
  try {
    for (const id of created.reverse()) await deleteSession(page, id);
    // 没走到保存那一步的辅助对话不在左侧栏里，右键删不到，直接软删会话行。
    if (sideChatId) {
      await page.evaluate(
        (sid) => window.electronAPI.localDb.sessions.update(sid, { status: 'deleted' }),
        sideChatId,
      );
    }
    await openNewDraftForProject(page, WS);
  } finally {
    await detach();
  }
});

const rail = () => page.locator('[data-panel-drag-root="right-tabs"]');
const tabBar = () => page.getByTestId('right-sidebar-tab-bar');

async function openSideChatPanel() {
  await expandRightPanel(page);
  const empty = page.getByRole('button', { name: /^开启辅助对话/ }).filter({ visible: true }).first();
  if (await empty.count()) {
    await press(empty);
    return;
  }
  await press(page.locator('button[aria-label="添加标签"]').first());
  await press(page.getByRole('menuitem').filter({ hasText: /^辅助对话/ }).first());
}

async function sideChatTabs(hostId) {
  const listed = await page.evaluate(
    (sid) => window.electronAPI.localDb.rightSidebarTabs.list({ sessionId: sid }),
    hostId,
  );
  return (listed?.tabs ?? []).filter((tab) => tab.kind === 'side-chat');
}

async function waitSideChatSessionId(hostId) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const id = (await sideChatTabs(hostId)).find((tab) => tab.state?.sessionId)?.state.sessionId;
    if (id) return id;
    await page.waitForTimeout(500);
  }
  throw new Error(`60 秒内没等到宿主 ${hostId} 的辅助对话会话`);
}

test(acc.case('D-1999', '辅助对话保存到左侧栏后关掉页签 → 左侧栏仍有这条任务，点开历史还在'), async () => {
  await openNewDraftForProject(page, WS);
  await chooseModel(page, FAST_MODEL);
  await sendChatMessage(page, '只回复 OK，不要任何其他内容。');
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const hostId = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(hostId);
  await waitSessionIdle(page, hostId);

  await openSideChatPanel();
  const sideId = await waitSideChatSessionId(hostId);
  sideChatId = sideId;
  assert.equal(await sessionRow(page, sideId).count(), 0, '没保存的辅助对话不应出现在左侧栏');

  // 一道随机加法：答案只可能来自辅助对话里模型的真回复。
  const a = 1000 + Math.floor(Math.random() * 8000);
  const b = 1000 + Math.floor(Math.random() * 8000);
  const answer = String(a + b);
  const editor = rail().locator('[contenteditable="true"]').first();
  await editor.click();
  await editor.type(`请计算 ${a} 加 ${b}，只回复结果数字，不要任何其他内容，也不要调用工具。`);
  await press(rail().getByRole('button', { name: '发送消息', exact: true }).first());
  await rail().getByText(answer, { exact: true }).first().waitFor({ timeout: 120_000 });

  await press(rail().getByRole('button', { name: '保存到左侧栏', exact: true }));
  await rail().getByText('已保存到左侧栏', { exact: true }).waitFor({ timeout: 10_000 });
  await sessionRow(page, sideId).waitFor({ timeout: 15_000 });
  created.push(sideId);

  // 从页签上的 × 关掉辅助对话。
  const pill = tabBar().locator('div')
    .filter({ has: page.getByText(/^辅助对话/) })
    .filter({ has: page.getByRole('button', { name: '关闭标签' }) })
    .last();
  await pill.hover();
  await press(pill.getByRole('button', { name: '关闭标签' }));
  await page.waitForFunction(
    async (sid) => !((await window.electronAPI.localDb.rightSidebarTabs.list({ sessionId: sid }))?.tabs ?? [])
      .some((tab) => tab.kind === 'side-chat'),
    hostId,
    { timeout: 10_000 },
  );

  await press(sessionRow(page, sideId));
  await page.waitForFunction((sid) => location.hash.includes(sid), sideId, { timeout: 15_000 });
  await page.locator('.msg-stream-items').getByText(answer, { exact: true }).first()
    .waitFor({ timeout: 30_000 });
});

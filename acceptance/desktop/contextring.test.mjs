// 状态栏上下文圆环：D-53 Codex 会话问完一轮后，hover 卡片里的「平均缓存命中率」显示百分比而不是「暂无」[A]；
import assert from 'node:assert/strict';
import { WEEKLY, acc, accName, after, app, before, chooseEngine, closeMenus, currentEngine, deleteSession, detach, ensureFixtureProject, ensureFixtureSshProject, openNewDraftForProject, sendChatMessage, sessionRow, sidebarStatus, test, waitSessionIdle } from './desktop.mjs';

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

for (const kind of ['AWB', 'SSH']) {
  test(acc.case('D-2280', `Codex 直接压缩冷会话（${kind} 项目）`), { skip: !WEEKLY && '每周档' }, async () => {
    const workspace = kind === 'AWB' ? WS : await ensureFixtureSshProject(page);
    await openNewDraftForProject(page, workspace, kind === 'AWB' ? {} : { worktree: null });
    await chooseEngine(page, 'Codex');
    const prompt = `${accName('compact')}：请只回复 OK，不要调用工具。`;
    const stream = page.locator('.msg-stream-items');
    await sendChatMessage(page, prompt);
    await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash));
    const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
    created.push(id);
    await stream.getByText('OK', { exact: true }).first().waitFor({ timeout: 90_000 });
    await waitSessionIdle(page, id);

    const row = sessionRow(page, id);
    const archive = () => row.getByRole('button', { name: '归档' }).filter({ visible: true }).first();
    await row.hover();
    await archive().click();
    await archive().click();
    try {
      await row.waitFor({ state: 'detached' });
      await sidebarStatus(page, '已归档');
      await row.click({ button: 'right' });
      await page.getByRole('menuitem', { name: '取消归档', exact: true }).click();
      await row.waitFor({ state: 'detached' });
    } catch (error) {
      await sidebarStatus(page, '已归档');
      if (await row.count()) await deleteSession(page, id);
      throw error;
    } finally {
      await sidebarStatus(page, '活跃');
    }

    await row.click();
    await stream.getByText(prompt, { exact: true }).waitFor();
    await sendChatMessage(page, '/compact');
    const confirmation = page.getByRole('alertdialog', { name: '压缩上下文？' });
    const success = page.getByText('上下文已压缩', { exact: true });
    const failure = page.getByText('压缩失败', { exact: true });
    await success.or(confirmation).or(failure).first().waitFor({ timeout: 120_000 });
    assert.equal(await confirmation.count(), 0, '/compact 应直接执行');
    assert.equal(await failure.count(), 0, '冷会话应恢复原线程后压缩');
    assert.equal(await success.count(), 1);
    await stream.getByText(prompt, { exact: true }).waitFor();
  });
}

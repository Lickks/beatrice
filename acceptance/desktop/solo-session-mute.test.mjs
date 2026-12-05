import assert from 'node:assert/strict';

import {
  acc,
  app,
  closeMenus,
  deleteSession,
  detach,
  ensureFixtureProject,
  fake,
  newSession,
  press,
  sendChatMessage,
  sessionRow,
  test,
  waitSessionIdle,
} from './desktop.mjs';

test(acc.case('D-2819', 'Solo 单会话免打扰保留灰色未读，且开关刷新后仍有效'), async () => {
  const { page } = await app();
  const sessionIds = [];
  const muteItem = page.getByTestId('session-toggle-notification-mute');
  const muteIcon = (id) => sessionRow(page, id).getByTestId('session-notifications-muted');
  const dot = (id, tone) => sessionRow(page, id).locator(`[data-attention-tone="${tone}"]`);

  async function openMuteMenu(id) {
    await sessionRow(page, id).click({ button: 'right' });
    await muteItem.waitFor();
  }

  async function completeInBackground(id, otherId, reply, tone) {
    const row = sessionRow(page, id);
    await row.click();
    await page.waitForURL((url) => url.hash.endsWith(`/${id}`));
    await sendChatMessage(page, fake({ sleep: 12, text: reply }));
    await row.getByRole('img', { name: '运行中' }).waitFor({ timeout: 20_000 });
    await sessionRow(page, otherId).click();
    await page.waitForURL((url) => url.hash.endsWith(`/${otherId}`));
    try {
      await dot(id, tone).waitFor({ timeout: 45_000 });
    } catch (error) {
      const status = await row.locator('[data-sidebar-right-status]').first()
        .getAttribute('data-sidebar-right-status', { timeout: 1_000 }).catch(() => null);
      const tones = await row.locator('[data-attention-tone]').evaluateAll(
        (dots) => dots.map((element) => element.getAttribute('data-attention-tone')),
      );
      throw new Error(`等到 ${tone} 未读点前超时，当前状态 ${status}，未读色 ${tones.join(', ')}`, { cause: error });
    }
  }

  try {
    await closeMenus(page);
    const workspace = await ensureFixtureProject(page);
    const mutedId = await newSession(page, workspace, fake({ text: 'acc-quiet-initial' }));
    sessionIds.push(mutedId);
    await page.getByText('acc-quiet-initial', { exact: true }).last().waitFor();
    await waitSessionIdle(page, mutedId);
    const normalId = await newSession(page, workspace, fake({ text: 'acc-normal-initial' }));
    sessionIds.push(normalId);
    await page.getByText('acc-normal-initial', { exact: true }).last().waitFor();
    await waitSessionIdle(page, normalId);

    await openMuteMenu(mutedId);
    assert.equal((await muteItem.textContent()).trim(), '开启免打扰');
    await press(muteItem);
    await muteIcon(mutedId).waitFor();

    await completeInBackground(mutedId, normalId, 'acc-quiet-result', 'muted');
    await completeInBackground(normalId, mutedId, 'acc-normal-result', 'done');
    assert.equal(await muteIcon(normalId).count(), 0);

    await page.reload();
    await muteIcon(mutedId).waitFor();
    await openMuteMenu(mutedId);
    assert.equal((await muteItem.textContent()).trim(), '取消免打扰');
    await press(muteItem);
    await muteIcon(mutedId).waitFor({ state: 'detached' });

    await page.reload();
    await openMuteMenu(mutedId);
    assert.equal((await muteItem.textContent()).trim(), '开启免打扰');
  } finally {
    try {
      await closeMenus(page);
      for (const id of sessionIds) await deleteSession(page, id);
    } finally {
      await detach();
    }
  }
});

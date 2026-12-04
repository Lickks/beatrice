import assert from 'node:assert/strict';

import {
  acc,
  app,
  closeMenus,
  deleteSession,
  detach,
  ensureFixtureProject,
  fake,
  go,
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

  async function completeInBackground(id, reply) {
    await go(page, `#/cc-agent/${id}`);
    await sendChatMessage(page, fake({ sleep: 8, text: reply }));
    await go(page, '#/cc-agent/new');
  }

  try {
    await closeMenus(page);
    const workspace = await ensureFixtureProject(page);
    const mutedId = await newSession(page, workspace, fake({ text: 'acc-quiet-initial' }));
    sessionIds.push(mutedId);
    await waitSessionIdle(page, mutedId);
    const normalId = await newSession(page, workspace, fake({ text: 'acc-normal-initial' }));
    sessionIds.push(normalId);
    await waitSessionIdle(page, normalId);

    await openMuteMenu(mutedId);
    assert.equal((await muteItem.textContent()).trim(), '开启免打扰');
    await press(muteItem);
    await muteIcon(mutedId).waitFor();

    await completeInBackground(mutedId, 'acc-quiet-result');
    await dot(mutedId, 'muted').waitFor({ timeout: 60_000 });
    await completeInBackground(normalId, 'acc-normal-result');
    await dot(normalId, 'done').waitFor({ timeout: 60_000 });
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

import assert from 'node:assert/strict';
import { acc, accName, app, closeMenus, deleteSession, detach, ensureFixtureProject, fake, newSession, press, test, waitSessionIdle } from './desktop.mjs';

test(acc.case('D-2299', 'Solo 收件箱延后和归档后可找回原会话'), async () => {
  const { page } = await app();
  let id;
  let startedInInbox;
  const taskList = page.getByRole('button', { name: '任务列表', exact: true });
  try {
    await closeMenus(page);
    const workspace = await ensureFixtureProject(page);
    id = await newSession(page, workspace, fake({ text: accName('solo-inbox') }));
    await waitSessionIdle(page, id);
    const inbox = page.getByTestId('solo-task-inbox');
    const row = () => inbox.locator(`[data-session-id="${id}"]`);
    const openInbox = () => press(page.getByRole('button', { name: '收件箱', exact: true }).first());
    startedInInbox = await taskList.isVisible();
    if (!startedInInbox) await openInbox();
    await row().locator('xpath=../..').getByRole('button', { name: '稍后处理', exact: true }).click();
    await inbox.getByRole('button', { name: '一小时后', exact: true }).click();
    await press(taskList);
    await openInbox();
    await press(inbox.getByRole('button', { name: /^稍后处理/ }));
    const snoozed = row().locator('xpath=../..').getByRole('button', { name: '立即恢复' });
    await snoozed.click();
    await row().click({ button: 'right' });
    await press(page.getByRole('menuitem', { name: '归档', exact: true }).first());
    const dialog = page.getByRole('alertdialog');
    if (await dialog.waitFor({ state: 'visible', timeout: 2_000 }).then(() => true, () => false)) await press(dialog.getByRole('button', { name: /归档/ }).last());
    await press(inbox.getByRole('button', { name: /^已归档/ }));
    const restore = row().locator('xpath=../..').getByRole('button', { name: '恢复任务' });
    await restore.click();
    await restore.waitFor({ state: 'detached' });
    assert.equal(await row().count(), 1);
  } finally {
    try {
      if (id) await deleteSession(page, id);
      if (startedInInbox === false && await taskList.isVisible()) await press(taskList);
    } finally {
      await detach();
    }
  }
});

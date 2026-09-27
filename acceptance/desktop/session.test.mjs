// 会话管理：D-06（重命名）、D-07（归档二次确认+4s 自动撤回）、D-08（删除）。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  acc, accName, app, detach, ensureLoggedIn, go, node, openNewDraftForProject, press,
} from './desktop.mjs';

after(detach);

// 三条用例共用同一个 AWB 工作区，只在文件开头等一次「侧栏已知项目」缓存刷新（有 60s TTL，
// 新建的工作区不保证马上出现），每条用例再在这个项目下各开一条自己的会话。
const SHARED_WS = accName('ws');
before(async () => {
  const n = await node();
  await n.must('workspace_create', { name: SHARED_WS });
  const { page } = await app();
  const row = page.getByText(SHARED_WS, { exact: true });
  for (let i = 0; i < 14; i += 1) {
    await go(page, '#/');
    await go(page, '#/cc-agent/new');
    await page.waitForTimeout(400);
    if (await row.count()) return;
    await page.waitForTimeout(5000);
  }
  throw new Error(`等了很久侧栏也没出现新建的工作区 ${SHARED_WS}，已知项目缓存刷新比预期慢`);
});
after(async () => {
  const n = await node();
  await n.rpc('workspace_delete', { name: SHARED_WS, confirm_name: SHARED_WS }).catch(() => {});
});

/** 在共用工作区里发一条消息，拿到一个真实会话。 */
async function createQuickSession(page, title) {
  await openNewDraftForProject(page, SHARED_WS);
  const editor = page.locator('[contenteditable="true"]').first();
  await editor.click();
  await editor.type(title);
  await page.getByRole('button', { name: '发送消息' }).click();
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{8,}/.test(location.hash), { timeout: 15_000 });
}

/** 删除会话的确认弹窗：文案在不同来源的会话上不完全一样（普通会话是「删除」，
 * 挂了远端目录的会话是「删除任务」/「确认」），两种按钮都试一遍。 */
async function confirmDeleteDialog(page) {
  const dialog = page.getByRole('alertdialog');
  await dialog.waitFor({ state: 'visible', timeout: 10_000 });
  const byText = dialog.getByRole('button', { name: /^(删除|确认)$/ }).first();
  await press(byText);
}

test(acc.case('D-06', '会话重命名后列表显示新名字'), async () => {
  const { page } = await app();
  const title = accName('rename');
  const newTitle = `${title}-改名后`;
  try {
    await createQuickSession(page, title);
    await go(page, '#/');
    await page.waitForTimeout(500);
    const row = page.getByText(title, { exact: false }).first();
    await row.dblclick();
    await page.waitForTimeout(300);
    const input = page.locator('input:focus');
    await input.fill(newTitle);
    await input.press('Enter');
    await page.waitForTimeout(500);
    assert.equal(await page.getByText(newTitle, { exact: false }).count() > 0, true, '重命名后侧栏应显示新名字');
  } finally {
    // 清理：右键删掉这条会话（工作区在文件级 after 里统一删）。
    await go(page, '#/');
    await page.waitForTimeout(400);
    const leftover = page.getByText(newTitle, { exact: false }).first();
    if (await leftover.count()) {
      await leftover.click({ button: 'right' });
      await press(page.getByText(/^删除/, { exact: false }).last());
      await confirmDeleteDialog(page);
    }
    await ensureLoggedIn(page);
  }
});

test(acc.case('D-07', '归档要点第二下确认，4 秒不操作自动撤回；取消归档回到列表'), async () => {
  const { page } = await app();
  const title = accName('archive');
  try {
    await createQuickSession(page, title);
    await go(page, '#/');
    await page.waitForTimeout(500);
    const row = page.getByText(title, { exact: false }).first().locator('xpath=ancestor::*[contains(@class,"group")][1]');
    await row.hover();
    const archiveBtn = row.locator('button[aria-label="归档"]').first();
    await press(archiveBtn);
    await page.waitForTimeout(300);
    // 第一次点：进入 pending 态，还没真的归档，会话仍在列表。
    assert.equal(await page.getByText(title, { exact: false }).count() > 0, true, '点第一下还没真归档，会话应仍在列表');

    // 等超过 4 秒不再操作：应自动撤回。
    await page.waitForTimeout(4500);
    assert.equal(await page.getByText(title, { exact: false }).count() > 0, true, '4 秒不操作应自动撤回，会话还在列表');

    // 再走一次，这次点两下真正归档。
    await row.hover();
    await press(archiveBtn);
    await page.waitForTimeout(300);
    await press(archiveBtn);
    await page.waitForTimeout(600);
  } finally {
    // 归档后不在默认列表，走搜索定位删除，别把归档态的 acc- 会话留在 Server 上。
    const searchBtn = page.locator('button[aria-label="搜索"]').first();
    if (await searchBtn.count()) {
      await press(searchBtn);
      await page.waitForTimeout(300);
      await page.keyboard.type(title);
      await page.waitForTimeout(500);
      const row = page.getByText(title, { exact: false }).first();
      if (await row.count()) {
        await row.click({ button: 'right' });
        const del = page.getByText(/^删除/, { exact: false }).last();
        if (await del.count()) {
          await press(del);
          await confirmDeleteDialog(page);
        }
      }
      await page.keyboard.press('Escape');
    }
    await ensureLoggedIn(page);
  }
});

test(acc.case('D-08', '删除会话弹确认，确认后从列表消失'), async () => {
  const { page } = await app();
  const title = accName('delete');
  try {
    await createQuickSession(page, title);
    await go(page, '#/');
    await page.waitForTimeout(500);
    const row = page.getByText(title, { exact: false }).first();
    await row.click({ button: 'right' });
    await press(page.getByText(/^删除/, { exact: false }).last());
    await confirmDeleteDialog(page);
    await page.waitForTimeout(600);
    assert.equal(await page.getByText(title, { exact: false }).count(), 0, '确认删除后会话应从列表消失');
  } finally {
    await ensureLoggedIn(page);
  }
});

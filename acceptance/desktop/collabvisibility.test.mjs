// D-1913：协同入口和 Worker 面板操作都必须在产品界面可见。
import assert from 'node:assert/strict';
import {
  acc, after, app, before, deleteSession, detach, ensureFixtureProject, newSession, openNewDraftForProject,
  test,
} from './desktop.mjs';

let page;
let project;
const created = [];

before(async () => {
  ({ page } = await app());
  project = await ensureFixtureProject(page);
});

after(async () => {
  try {
    for (const id of created) await deleteSession(page, id).catch(() => {});
  } finally {
    await detach();
  }
});

async function assertCollabMenuVisible() {
  await page.getByRole('button', { name: '操作菜单' }).first().click();
  await page.getByText('协同模式', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
}

async function assertCollabPopupOpens() {
  await page.getByRole('button', { name: '操作菜单' }).first().click();
  await page.getByText('协同模式', { exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('开启协同', { exact: true }).first().waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
}

test(acc.case('D-1975', '「+」→协同模式先弹出「开启协同」弹窗，按 Esc 可关闭'), async () => {
  await openNewDraftForProject(page, project);
  await assertCollabPopupOpens();

  const id = await newSession(page, project, '只回复 READY');
  created.push(id);
  await page.waitForTimeout(500);
  await assertCollabPopupOpens();
});

test(acc.case('D-1913', '新建草稿和已有会话的操作菜单都显示协同模式入口'), async () => {
  await openNewDraftForProject(page, project);
  await assertCollabMenuVisible();

  const id = await newSession(page, project, '只回复 READY');
  created.push(id);
  await page.waitForTimeout(500);
  await assertCollabMenuVisible();
  assert.ok((await page.locator('body').innerText()).includes('协同模式'));
});

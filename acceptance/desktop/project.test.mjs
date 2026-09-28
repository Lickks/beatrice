// 项目：D-04 新建 SSH 项目、D-05 右键移除 SSH 项目。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  SSH_BASE, SSH_HOST, acc, accName, addSshProject as addSshProjectVia, app, closeMenus, detach, fileRow, go, node, press,
  sshProjectRow, waitSshProjectRow, withSshUploadEnabled,
} from './desktop.mjs';

let page;
let n;
const dirs = [];

before(async () => {
  ({ page } = await app());
  n = await node();
});

after(async () => {
  for (const dir of dirs) {
    await removeSshProject(dir).catch(() => {});
    await n.rpc('ssh_fs_delete', { host: SSH_HOST, path: `${SSH_BASE}/${dir}/seed.txt` });
  }
  // 删远端目录要临时打开 SSH 上传开关（全局设置，等下发较慢），所有目录一次删完。
  await withSshUploadEnabled(async () => {
    for (const dir of dirs) await n.rpc('ssh_fs_delete', { host: SSH_HOST, path: `${SSH_BASE}/${dir}` });
  });
  await detach();
});

async function addSshProject(dir) {
  dirs.push(dir);
  await addSshProjectVia(page, dir);
}

const sshRow = (dir) => sshProjectRow(page, dir);
const waitSshRow = (dir) => waitSshProjectRow(page, dir);

async function removeSshProject(dir) {
  await closeMenus(page);
  await go(page, '#/cc-agent/new');
  const row = sshRow(dir);
  if (!(await row.count())) return;
  await row.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '移除项目', exact: true }).click();
  const dialog = page.getByRole('alertdialog');
  await dialog.waitFor();
  await dialog.getByRole('button', { name: /^移除/ }).first().click();
  await row.waitFor({ state: 'detached' });
}

test(acc.case('D-04', '新建 SSH 项目：项目出现，文件树列出远端文件'), async () => {
  const dir = accName('sshproj');
  await addSshProject(dir);
  await waitSshRow(dir);
  await sshRow(dir).click({ button: 'right' });
  await press(page.getByRole('menuitem', { name: '查看文件', exact: true }).first());
  await page.waitForFunction(() => location.hash.includes('/cc-agent/files/'));
  if (!(await fileRow(page, 'seed.txt').waitFor({ timeout: 20_000 }).then(() => true, () => false))) {
    const rows = await page.locator('[class*="group/file-row"]').allInnerTexts();
    assert.fail(`文件树应列出远端的 seed.txt，实际：${rows.join(' / ') || '（空）'}，页面 ${await page.evaluate(() => location.hash)}`);
  }
});

test(acc.case('D-05', '右键移除 SSH 项目，项目消失'), async () => {
  const dir = accName('sshdel');
  await addSshProject(dir);
  await waitSshRow(dir);
  await removeSshProject(dir);
  await go(page, '#/');
  await go(page, '#/cc-agent/new');
  await page.waitForTimeout(500);
  if (await sshRow(dir).count()) throw new Error('刷新侧栏后移除的 SSH 项目又出现了');
});

// 项目：D-04 新建 SSH 项目、D-05 右键移除 SSH 项目。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  acc, accName, app, closeMenus, detach, fileRow, go, node, press, withSshUploadEnabled,
} from './desktop.mjs';

const SSH_HOST = 'sshwalk-target';
const SSH_BASE = '/home/sshtest';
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

/** SSH 项目在侧栏的名字由主机和路径拼成，按目录名匹配项目行。 */
const sshRow = (dir) => page.locator('[data-project-header="true"]').filter({ hasText: dir }).first();

/** 侧栏「新建项目 → 远程连接」，选主机、填远端路径、添加为项目。 */
async function addSshProject(dir) {
  dirs.push(dir);
  await n.must('ssh_fs_write', { host: SSH_HOST, path: `${SSH_BASE}/${dir}/seed.txt`, content: 'acc seed\n' });
  await closeMenus(page);
  await go(page, '#/cc-agent/new');
  await press(page.locator('button[aria-label="新建项目"]').first());
  // 菜单可能弹在可视区外，click() 会一直等滚动；按事件派发。
  await press(page.locator('[role^="menuitem"]').filter({ hasText: /^远程连接$/ }).first());
  await page.locator('select').first().selectOption(SSH_HOST);
  // 弹窗是个远端目录浏览器：填路径后要点「转到」进到目标目录，「添加为项目」加的是当前所在目录。
  const dialog = page.getByRole('dialog');
  const pathInput = dialog.locator('input[placeholder^="/home/"]').last();
  // 选主机后会异步载入主机的默认目录并改写路径框，等它载完再填，否则会被覆盖。
  await dialog.getByText('显示隐藏目录', { exact: true }).waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll('[role="dialog"] input')].some((i) => i.value.startsWith('/')));
  await pathInput.fill(`${SSH_BASE}/${dir}`);
  await dialog.getByRole('button', { name: '转到', exact: true }).click();
  // 真正进到了目标目录：列表里不再有它自己（父目录的列表里有），并显示「没有子目录」。
  // 只看路径框不行 —— 刚填进去的值马上就等于目标路径，跳转还没发生。
  await page.waitForFunction((name) => [...document.querySelectorAll('[role="dialog"]')].some((d) =>
    d.innerText.includes('没有子目录') && ![...d.querySelectorAll('button')].some((b) => b.innerText.trim() === name)), dir);
  await dialog.getByRole('button', { name: '添加为项目', exact: true }).click();
  // 添加成功后弹窗关闭，并直接为这个项目开一个新草稿（顶部显示项目名）。
  await page.getByTestId('create-agent-shell').getByText(dir, { exact: false }).first().waitFor({ timeout: 20_000 });
}

/** 新加的项目应在侧栏出现（切一下路由触发重新挂载）。给 20 秒：再久用户会以为没加上。 */
async function waitSshRow(dir, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await go(page, '#/');
    await go(page, '#/cc-agent/new');
    if (await sshRow(dir).waitFor({ timeout: 3000 }).then(() => true, () => false)) return;
  }
  throw new Error(`侧栏 ${timeoutMs / 1000} 秒内没出现 SSH 项目 ${dir}`);
}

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

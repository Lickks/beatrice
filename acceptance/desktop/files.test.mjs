// 文件：D-16 文件树（展开、刷新、新建、改名、删除）、D-17 打开文件编辑保存。
// 每一步都经 Server 接口独立核对，不只看界面。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  acc, accName, app, closeMenus, detach, ensureFixtureProject, fileRow as row, go, node, press, projectMenu,
} from './desktop.mjs';

let page;
let n;
let WS;
const DIR = accName('dir');

before(async () => {
  ({ page } = await app());
  n = await node();
  WS = await ensureFixtureProject(page);
  // 文件树是虚拟列表：先清掉以前留下的 acc- 文件，免得新建的行排到可视区外渲染不出来。
  await n.shell(WS, 'rm -rf acc-dir-* acc-mention-* acc-probe acc-top.txt');
});

after(async () => {
  try {
    const list = await n.rpc('fs_list', { workspace: WS, path: DIR });
    for (const e of list.body.result?.entries ?? []) await n.rpc('fs_delete', { workspace: WS, path: `${DIR}/${e.name}` });
    await n.rpc('fs_delete', { workspace: WS, path: DIR });
  } finally {
    await detach();
  }
});

const fileRow = (name) => row(page, name);

async function openFiles() {
  await closeMenus(page);
  await go(page, '#/cc-agent/new');
  await projectMenu(page, WS, '查看文件');
  await page.waitForFunction(() => location.hash.includes('/cc-agent/files/'));
}

async function refresh() {
  const btn = page.locator('button[aria-busy]').first();
  await btn.click();
  await page.waitForFunction((el) => el.getAttribute('aria-busy') === 'false', await btn.elementHandle(), { timeout: 15_000 });
}

async function rowMenu(name, item) {
  await closeMenus(page);
  await fileRow(name).click({ button: 'right' });
  await page.locator('[role^="menuitem"]').filter({ hasText: new RegExp(`^${item}$`) }).first().click();
}

async function serverNames(path) {
  const r = await n.rpc('fs_list', { workspace: WS, path });
  return (r.body.result?.entries ?? []).map((e) => e.name);
}

async function eventually(fn, message, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > deadline) assert.fail(message);
    await new Promise((r) => setTimeout(r, 300));
  }
}

test(acc.case('D-16', '文件树：展开、刷新（转圈能停下）、新建、改名、删除'), async () => {
  await openFiles();

  // 刷新：打开后才在 Server 上建的目录，点刷新后出现，转圈停下。
  await n.must('fs_write', { workspace: WS, path: `${DIR}/inner.txt`, content: 'inner' });
  await refresh();
  await fileRow(DIR).waitFor();

  // 展开。
  await fileRow(DIR).click();
  await fileRow('inner.txt').waitFor();

  // 新建文件。
  await rowMenu(DIR, '新建文件');
  const input = page.locator('input:focus');
  await input.fill('created.txt');
  await input.press('Enter');
  await fileRow('created.txt').waitFor();
  await eventually(async () => (await serverNames(DIR)).includes('created.txt'), 'Server 上应出现新建的 created.txt');

  // 改名。
  await rowMenu('created.txt', '重命名');
  const rename = page.locator('input:focus');
  await rename.fill('renamed.txt');
  await rename.press('Enter');
  await fileRow('renamed.txt').waitFor();
  await eventually(async () => {
    const names = await serverNames(DIR);
    return names.includes('renamed.txt') && !names.includes('created.txt');
  }, 'Server 上应只剩改名后的 renamed.txt');

  // 删除。
  await rowMenu('renamed.txt', '删除文件');
  const dialog = page.getByRole('alertdialog');
  if (await dialog.waitFor({ timeout: 2000 }).then(() => true, () => false)) {
    await dialog.getByRole('button', { name: /^(删除|确认|确定)/ }).first().click();
  }
  await fileRow('renamed.txt').waitFor({ state: 'detached' });
  await eventually(async () => !(await serverNames(DIR)).includes('renamed.txt'), 'Server 上 renamed.txt 应已删除');
});

test(acc.case('D-17', '打开文件编辑保存，关掉重开内容已保存'), async () => {
  await n.must('fs_write', { workspace: WS, path: `${DIR}/edit.txt`, content: 'before' });
  await openFiles();
  await refresh();
  // 目录可能还保持着上个用例展开的状态，这时再点会收起。
  if (!(await fileRow('edit.txt').waitFor({ timeout: 2000 }).then(() => true, () => false))) await fileRow(DIR).click();
  await fileRow('edit.txt').click();
  const editor = page.locator('.cm-content').first();
  await editor.getByText('before').waitFor();

  const text = accName('saved');
  await editor.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.type(text);
  await page.keyboard.press('Control+S');
  await eventually(async () => (await n.rpc('fs_read', { workspace: WS, path: `${DIR}/edit.txt` })).body.result?.content === text,
    'Server 上的文件内容应变成保存的新内容');

  // 以前的运行可能留着同名页签，关最后打开的这个。
  await press(page.getByRole('button', { name: '关闭 edit.txt' }).last());
  await fileRow('edit.txt').click();
  await page.locator('.cm-content').first().getByText(text).waitFor();
});

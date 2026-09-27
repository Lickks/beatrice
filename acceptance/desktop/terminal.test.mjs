// 终端：D-18 打开终端执行命令有回显，所在目录是项目目录。
import { test, before, after } from 'node:test';
import { acc, app, deleteSession, detach, ensureFixtureProject, newSession } from './desktop.mjs';

let page;
let WS;
const created = [];

before(async () => {
  ({ page } = await app());
  WS = await ensureFixtureProject(page);
});

after(async () => {
  for (const id of created) await deleteSession(page, id).catch(() => {});
  await detach();
});

test(acc.case('D-18', '打开终端执行命令有回显'), async () => {
  const id = await newSession(page, WS);
  created.push(id);
  // Ctrl+` 打开终端面板（已开则聚焦），不受右侧栏收起 / 上次停在哪个标签影响。
  await page.keyboard.press('Control+Backquote');
  const term = page.locator('.xterm').filter({ visible: true }).first();
  await term.waitFor({ timeout: 20_000 });
  await term.locator('.xterm-helper-textarea').focus();
  // 命令里没有 42，只有真的执行了输出里才会出现 acc-42。
  await page.keyboard.type('echo acc-$((20+22)); pwd\n');
  const rows = term.locator('.xterm-rows');
  await rows.getByText('acc-42').first().waitFor({ timeout: 15_000 });
  await rows.getByText(new RegExp(`/${WS}\\s*$`, 'm')).first().waitFor({ timeout: 5_000 });
});

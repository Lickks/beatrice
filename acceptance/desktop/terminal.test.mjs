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
  // 右侧栏会记住上次开过的标签：终端已经在就直接用，不在才点入口。
  const term = page.locator('.xterm').filter({ visible: true }).first();
  if (!(await term.waitFor({ timeout: 3000 }).then(() => true, () => false))) {
    await page.getByRole('button', { name: /^(打开终端|显示终端)/ }).first().click();
    await term.waitFor();
  }
  await term.click();
  // 命令里没有 42，只有真的执行了输出里才会出现 acc-42。
  await page.keyboard.type('echo acc-$((20+22)); pwd\n');
  const rows = term.locator('.xterm-rows');
  await rows.getByText('acc-42').first().waitFor({ timeout: 15_000 });
  await rows.getByText(new RegExp(`/${WS}\\s*$`, 'm')).first().waitFor({ timeout: 5_000 });
});

// 终端：D-18 打开终端执行命令有回显，所在目录是项目目录。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { acc, app, deleteSession, detach, ensureFixtureProject, expandRightPanel, newSession } from './desktop.mjs';

let page;
let WS;
const created = [];

before(async () => {
  ({ page } = await app());
  WS = await ensureFixtureProject(page);
});

after(async () => {
  try {
    for (const id of created) await deleteSession(page, id).catch(() => {});
  } finally {
    await detach();
  }
});

test(acc.case('D-18', '打开终端执行命令有回显'), async () => {
  const id = await newSession(page, WS);
  created.push(id);
  // 新会话右侧栏默认收起：先展开，再从空态入口或已有的终端页签打开终端。
  await expandRightPanel(page);
  const open = page.getByRole('button', { name: /^打开终端/ }).filter({ visible: true }).first();
  if (await open.count()) await open.click();
  else await page.getByTestId('right-sidebar-tab-bar').getByText(/^终端 \d+$/).first().click();
  const term = page.locator('.xterm').filter({ visible: true }).first();
  await term.waitFor({ timeout: 20_000 });
  const width = await term.evaluate((el) => el.getBoundingClientRect().width);
  assert.ok(width > 50, `终端面板宽度只有 ${width}px，看不见也输入不了`);
  const screen = async () => (await term.locator('.xterm-rows').innerText()).replace(/\n/g, '');
  // 新开的终端要等后台 shell 连上（开始有输出）再输入，否则按键会丢。
  const ready = Date.now() + 20_000;
  while (!(await screen()).trim() && Date.now() < ready) await page.waitForTimeout(300);
  await page.waitForTimeout(1000);
  await term.locator('.xterm-helper-textarea').focus();
  // 终端进程在收起、切会话时都不结束，可能停在分页或补全提问里：先退出，再回车把残留的一行交掉
  // （这个 shell 没有作业控制，Ctrl+C 不一定能清掉当前行）。
  for (const key of ['q', 'Control+C', 'Enter']) await page.keyboard.press(key);
  // 命令里没有 42，只有真的执行了输出里才会出现 acc-42。
  await page.keyboard.type('echo acc-$((20+22)); pwd\n');
  // 终端按列宽折行，按整屏文字（去掉换行）判断。
  const deadline = Date.now() + 15_000;
  let text = '';
  while (Date.now() < deadline) {
    text = await screen();
    if (text.includes('acc-42') && text.includes(`/${WS}`)) return;
    await page.waitForTimeout(300);
  }
  throw new Error(`终端里应出现 acc-42 和项目目录 /${WS}，实际末尾：${text.slice(-200)}`);
});

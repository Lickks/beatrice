// 自动化：D-24 在 AWB 项目上建自动化任务 → 保存成功，到点执行。
// 自动化任务和运行记录只存在桌面本地，Server 没有对外接口可查，只能看界面。
import { test, before, after } from 'node:test';
import { NIGHTLY, acc, accName, app, closeMenus, detach, ensureFixtureProject, go, press } from './desktop.mjs';

let page;
let WS;
const NAME = accName('auto');

/** 新建 / 编辑表单按 Esc 关不掉，点它自己的「关闭」。 */
async function closeDialog() {
  await closeMenus(page);
  const close = page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true });
  if (await close.count()) await press(close.first());
}

before(async () => {
  if (!NIGHTLY) return;
  ({ page } = await app());
  WS = await ensureFixtureProject(page);
});

after(async () => {
  if (!NIGHTLY) return;
  // 删掉这条自动化，免得之后每分钟都在测试项目里开新会话。
  await closeDialog().catch(() => {});
  const cell = page.getByRole('button').filter({ hasText: NAME }).first();
  if (await cell.count()) {
    await cell.click({ button: 'right' });
    await press(page.getByRole('menuitem', { name: '删除自动化' }).first()).catch(() => {});
    const dialog = page.getByRole('alertdialog');
    if (await dialog.waitFor({ timeout: 3000 }).then(() => true, () => false)) {
      await press(dialog.getByRole('button', { name: /^(停止并删除|删除)$/ }).first());
    }
  }
  await detach();
});

test(acc.case('D-24', '在 AWB 项目上建自动化任务 → 保存成功，到点执行'), { skip: !NIGHTLY && '夜间档' }, async () => {
  await closeDialog();
  await go(page, '#/cc-agent/scheduled');
  await press(page.getByRole('button', { name: '新建自动化', exact: true }).first());
  const dialog = page.getByRole('dialog');
  await dialog.getByPlaceholder('为这个自动化命名').fill(NAME);

  // 计划：每 1 分钟。
  await press(dialog.getByRole('button', { name: /^Cron/ }).first());
  await press(page.getByRole('button', { name: /^Minutes/ }).first());
  await page.locator('[data-radix-popper-content-wrapper] input').last().fill('1');
  await page.keyboard.press('Escape');

  // 项目：提示词下面那个项目按钮，选测试项目。
  await press(dialog.locator('textarea').locator('xpath=following::button[1]'));
  await press(page.getByRole('button', { name: new RegExp(`^${WS} awb://${WS}`) }).first());
  await dialog.locator('textarea').fill('acc：请只回复 OK');
  await press(dialog.getByRole('button', { name: '创建自动化' }));
  await dialog.waitFor({ state: 'hidden' });

  // 保存成功：列表里出现，选中后等第一次到点运行成功（每分钟一次，给 3 分钟）。
  const cell = page.getByRole('button').filter({ hasText: NAME }).first();
  await cell.waitFor();
  await cell.click();
  await page.getByLabel('状态：成功').first().waitFor({ timeout: 180_000 });
});

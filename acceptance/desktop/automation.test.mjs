// 自动化：D-23 SSH 项目上建自动化任务、D-24 AWB 项目上建自动化任务并到点执行。
// 自动化任务和运行记录只存在桌面本地，Server 没有对外接口可查，只能看界面。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  NIGHTLY, acc, accName, app, closeMenus, detach, ensureFixtureProject, ensureFixtureSshProject, go, press,
} from './desktop.mjs';

let page;
const created = [];
const FAST_MODEL = 'glm-5.3-flash';
/** 新建自动化表单（下拉浮层也是 role=dialog，按表单标题区分）。 */
const form = () => page.getByRole('dialog', { name: '创建自动化' });

/** 新建 / 编辑表单按 Esc 关不掉，点它自己的「关闭」。 */
async function closeDialog() {
  await closeMenus(page);
  const close = form().getByRole('button', { name: '关闭', exact: true });
  if (await close.count()) await press(close.first());
}

/** 打开新建表单，填标题、选项目、填提示词。返回表单。 */
async function newAutomation(name, project) {
  await closeDialog();
  await go(page, '#/cc-agent/scheduled');
  await press(page.getByRole('button', { name: '新建自动化', exact: true }).first());
  const dialog = form();
  await dialog.getByPlaceholder('为这个自动化命名').fill(name);
  // 项目：提示词下面那个项目按钮。
  await press(dialog.locator('textarea').locator('xpath=following::button[1]'));
  await press(page.getByRole('button', { name: new RegExp(`^${project} `) }).first());
  await dialog.locator('textarea').fill('acc：请只回复 OK');
  // 表单默认带上次用过的模型，可能已不在 Server 目录里；显式选一个在用的。
  await press(dialog.getByRole('button', { name: '模型', exact: true }));
  await press(page.getByRole('listbox', { name: '模型列表' }).getByRole('option').filter({ hasText: new RegExp(`^${FAST_MODEL}`) }).first());
  await page.keyboard.press('Escape');
  return dialog;
}

async function create(dialog, name) {
  await press(dialog.getByRole('button', { name: '创建自动化' }));
  await dialog.waitFor({ state: 'hidden' });
  created.push(name);
  const cell = page.getByRole('button').filter({ hasText: name }).first();
  await cell.waitFor();
  return cell;
}

/** 删掉用例建的自动化，免得之后每分钟都在测试项目里开新会话。 */
async function deleteAutomation(name) {
  await closeDialog();
  await go(page, '#/cc-agent/scheduled');
  const cell = page.getByRole('button').filter({ hasText: name }).first();
  if (!(await cell.waitFor({ timeout: 3000 }).then(() => true, () => false))) return;
  await cell.click({ button: 'right' });
  await press(page.getByRole('menuitem', { name: '删除自动化' }).first());
  const dialog = page.getByRole('alertdialog');
  await dialog.waitFor();
  await press(dialog.getByRole('button', { name: /^(停止并删除|删除)$/ }).first());
  await cell.waitFor({ state: 'detached' });
}

before(async () => { ({ page } = await app()); });

after(async () => {
  for (const name of created) await deleteAutomation(name).catch(() => {});
  await detach();
});

test(acc.case('D-23', '在 SSH 项目上建自动化任务 → 能保存；表单不提供脚本模式、前置检查和工作副本，并说明原因'), async () => {
  const project = await ensureFixtureSshProject(page);
  const name = accName('auto-ssh');
  const dialog = await newAutomation(name, project);
  await dialog.getByText(/SSH 项目暂不支持脚本模式、前置检查和工作副本/).waitFor();
  for (const option of ['仅运行脚本', '前置检查', '工作副本']) {
    assert.equal(await dialog.getByRole('button', { name: option }).count(), 0, `SSH 项目的表单不应提供「${option}」`);
  }
  await create(dialog, name);
});

test(acc.case('D-24', '在 AWB 项目上建自动化任务 → 保存成功，到点执行'), { skip: !NIGHTLY && '夜间档' }, async () => {
  const project = await ensureFixtureProject(page);
  const name = accName('auto');
  const dialog = await newAutomation(name, project);
  // 计划：每 1 分钟。
  await press(dialog.getByRole('button', { name: /^Cron/ }).first());
  await press(page.getByRole('button', { name: /^Minutes/ }).first());
  await page.locator('[data-radix-popper-content-wrapper] input').last().fill('1');
  await page.keyboard.press('Escape');
  const cell = await create(dialog, name);

  // 选中后等第一次到点运行成功（每分钟一次，给 3 分钟）。
  await cell.click();
  await page.getByLabel('状态：成功').first().waitFor({ timeout: 180_000 });
});

// 技能开关：D-50。技能中心详情页的开关 → 刷新后保持；新会话的斜杠菜单跟着开关走。
import assert from 'node:assert/strict';
import {
  WEEKLY, acc, after, app, before, closeMenus, detach, ensureFixtureProject, go, node, openNewDraftForProject, test,
} from './desktop.mjs';

let page;
before(async () => { ({ page } = await app()); });
after(detach);

const weekly = { skip: !WEEKLY && '每周档' };

async function openSkillDetail(name) {
  await go(page, `#/skillhub/local/skill/global/${name}`);
  const toggle = page.getByRole('switch', { name: `启用技能「${name}」` });
  await toggle.waitFor({ timeout: 30_000 });
  return toggle;
}

/** 新草稿里敲 `/<name>`，返回斜杠菜单里有没有这一项。 */
async function slashMenuHas(project, name) {
  await openNewDraftForProject(page, project);
  const editor = page.locator('[contenteditable="true"]').first();
  await editor.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Delete');
  await editor.type(`/${name}`);
  const item = page.getByRole('button', { name, exact: true });
  // 菜单打开时会强制重新拉一次技能列表，给它时间
  const shown = await item.waitFor({ timeout: 10_000 }).then(() => true, () => false);
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Delete');
  await closeMenus(page);
  return shown;
}

test(acc.case('D-50', '技能中心关掉技能 → 刷新后仍关闭、斜杠菜单找不到；重新打开 → 又出现'), weekly, async () => {
  const project = await ensureFixtureProject(page);
  const n = await node();
  const name = `acc-d48-${Date.now().toString(36)}`;
  await n.must('skill_install', { skill_md: `---\nname: ${name}\ndescription: acc D-50 占位技能\n---\n\n# ${name}\n`, name });
  try {
    assert.equal(await slashMenuHas(project, name), true, '刚装的技能应出现在斜杠菜单里');

    let toggle = await openSkillDetail(name);
    assert.equal(await toggle.getAttribute('aria-checked'), 'true', '刚装的技能开关应是开着的');
    await toggle.click();
    await page.getByRole('switch', { name: `启用技能「${name}」`, checked: false }).waitFor();

    await page.reload();
    toggle = await openSkillDetail(name);
    assert.equal(await toggle.getAttribute('aria-checked'), 'false', '刷新后开关应仍是关闭');
    assert.equal(await slashMenuHas(project, name), false, '关掉的技能不应出现在斜杠菜单里');

    toggle = await openSkillDetail(name);
    await toggle.click();
    await page.getByRole('switch', { name: `启用技能「${name}」`, checked: true }).waitFor();
    assert.equal(await slashMenuHas(project, name), true, '重新打开后斜杠菜单里应又出现');
  } finally {
    await n.must('skill_uninstall', { name });
  }
});

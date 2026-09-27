// 设置：D-21 新增 MCP 服务器后出现在列表里（切走再回来仍在），删掉后消失。
import { test, before, after } from 'node:test';
import { acc, accName, app, closeMenus, detach, go } from './desktop.mjs';

let page;
before(async () => { ({ page } = await app()); });
after(detach);

const TOOLS = '#/settings?tab=builtin-tools';

test(acc.case('D-21', '设置里新增 MCP 服务器，保存后出现在列表里'), async () => {
  const name = accName('mcp');
  await closeMenus(page);
  await go(page, TOOLS);
  // 弹窗标题也叫「添加 MCP 服务器」，只点页面上看得见的那个入口。
  await page.getByText('添加 MCP 服务器', { exact: true }).filter({ visible: true }).first().click();
  await page.getByPlaceholder('例如 我的工具箱').fill(name);
  await page.getByPlaceholder('https://example.com/mcp').fill('http://127.0.0.1:9/acc-mcp');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  const row = page.getByText(name, { exact: true }).first();
  try {
    await row.waitFor();
    // 切走再回来仍在：不是只停留在弹窗的本地状态里。
    await go(page, '#/cc-agent/new');
    await go(page, TOOLS);
    await row.waitFor();
  } finally {
    await closeMenus(page);
    await go(page, TOOLS);
    if (await row.waitFor({ timeout: 3000 }).then(() => true, () => false)) {
      const line = page.locator('div').filter({ has: row }).filter({ has: page.getByRole('button', { name: '删除' }) }).last();
      await line.getByRole('button', { name: '删除' }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: '删除' }).click();
      await row.waitFor({ state: 'detached' });
    }
  }
});

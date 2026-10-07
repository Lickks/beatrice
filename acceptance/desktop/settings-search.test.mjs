// 设置搜索与存储：D-39 搜「模型目录」定位到 Server 模型页、搜「协同」无结果；D-40 存储页显示本机数据库占用，关于页存储空间卡片仍在。
import assert from 'node:assert/strict';
import { WEEKLY, acc, after, app, before, closeMenus, detach, go, test } from './desktop.mjs';

const weekly = { skip: !WEEKLY && '每周档' };
let page;
before(async () => { ({ page } = await app()); });
after(detach);

async function search(text) {
  await closeMenus(page);
  await go(page, '#/settings?tab=general');
  const box = page.getByRole('textbox', { name: '搜索设置' }).or(page.getByRole('searchbox', { name: '搜索设置' })).first();
  await box.waitFor();
  await box.fill(text);
  return box;
}

test(acc.case('D-39', '设置搜索「模型目录」定位到 Server 模型页，搜「协同」无结果'), weekly, async () => {
  const box = await search('模型目录');
  const results = page.getByRole('listbox', { name: '设置搜索结果' }).or(page.getByRole('list', { name: '设置搜索结果' })).first();
  await results.waitFor();
  await results.getByText(/模型目录/).first().click();
  await page.waitForFunction(() => location.hash.includes('tab=providers'), null, { timeout: 10_000 });
  // Server 模型页：标题「模型目录」，列表来源是 Beatrice Server。
  await page.getByText('模型目录', { exact: true }).first().waitFor();
  await page.getByText(/正在获取模型目录|来源/).first().waitFor();

  await box.fill('');
  await search('协同');
  await page.getByText('没有匹配的设置', { exact: true }).first().waitFor({ timeout: 5_000 });
  await box.fill('');
});

test(acc.case('D-40', '设置存储页显示本机数据库占用，关于页存储空间卡片仍在'), weekly, async () => {
  await closeMenus(page);
  await go(page, '#/settings?tab=storage');
  const panel = page.locator('#settings-panel-storage');
  await panel.waitFor();
  await panel.getByText('数据库', { exact: true }).first().waitFor();
  await panel.getByText(/占用\s*[\d.]+\s*(B|KB|MB|GB)/).first().waitFor({ timeout: 15_000 });
  assert.equal(await panel.getByText(/Cindy/).count(), 0, '存储页文案不应出现 Cindy');

  await go(page, '#/settings?tab=about');
  await page.getByText('存储空间', { exact: true }).first().waitFor();
  await page.getByText('媒体文件占用', { exact: true }).first().waitFor();
});

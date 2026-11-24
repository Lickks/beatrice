// 在开发窗口重新加载本批 renderer，读回 Vite 随页面发出的提交标记。
import { attach } from '/workspace/acceptance/desktop/desktop.mjs';

const { page, browser } = await attach();
try {
  // 只去掉 hash 可能是同文档导航；显式刷新 renderer 才能读到新的页面标记。
  await page.evaluate(() => history.replaceState(null, '', '/'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(sha =>
    document.querySelector('meta[name="beatrice-selftest-sha"]')?.content === sha &&
    document.querySelector('#root')?.childElementCount > 0, process.argv[2], { timeout: 15000 });
  await page.getByTestId('login-awb-submit').or(page.getByRole('link', { name: /^设置，当前用户：/ })).first()
    .waitFor({ state: 'visible', timeout: 60000 });
  if (process.argv[3]) await page.screenshot({ path: process.argv[3] });
} finally {
  await browser.close();
}

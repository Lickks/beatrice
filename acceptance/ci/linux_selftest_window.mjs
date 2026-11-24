// 在开发窗口重新加载本批 renderer，读回 Vite 随页面发出的提交标记。
import { attach } from '../desktop/desktop.mjs';

const { page, browser } = await attach();
try {
  await page.goto(new URL('/', page.url()).href, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(sha =>
    document.querySelector('meta[name="beatrice-selftest-sha"]')?.content === sha &&
    document.querySelector('#root')?.childElementCount > 0, process.argv[2], { timeout: 15000 });
  if (process.argv[3]) await page.screenshot({ path: process.argv[3] });
} finally {
  await browser.close();
}

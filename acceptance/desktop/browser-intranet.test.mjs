import { randomUUID } from 'node:crypto';
import {
  acc, after, app, before, chooseEngine, chooseModel, choosePermission, currentEngine,
  deleteSession, detach, ensureFixtureProject, fake, openNewDraftForProject, sendChatMessage,
  serveHtml, test, waitSessionIdle,
} from './desktop.mjs';

let page;
let project;
let originalEngine;

before(async () => {
  ({ page } = await app());
  project = await ensureFixtureProject(page);
  await openNewDraftForProject(page, project);
  originalEngine = await currentEngine(page);
});

after(async () => {
  try {
    await openNewDraftForProject(page, project);
    await chooseEngine(page, originalEngine);
  } finally {
    await detach();
  }
});

for (const [backend, name] of [['rsb-webview', '侧边栏内置浏览器'], ['external', '独立外置浏览器']]) {
  test(acc.case('D-2278', `${name}能打开本机页面并读取标题`), async () => {
    const marker = `acc-intranet-${randomUUID()}`;
    const originalBackend = await page.evaluate(() => window.electronAPI.browserBackend.getState());
    const site = await serveHtml(`<title>${marker}</title><h1>${marker}</h1>`);
    let sessionId;
    try {
      await page.evaluate((kind) => window.electronAPI.browserBackend.setKind(kind), backend);
      await openNewDraftForProject(page, project);
      await chooseEngine(page, 'Claude');
      await chooseModel(page, 'glm-5.3-flash');
      await choosePermission(page, '完全访问');
      const callBrowser = (args) => ({ tool: 'beatrice_browser__call_tool', input: { name: 'browser', args } });
      const targetId = '{{recall:"tabId"\\s*:\\s*"([A-Za-z0-9_-]+)"}}';
      await sendChatMessage(page, fake(
        callBrowser({ action: 'open', url: site.url }),
        callBrowser({ action: 'navigate', targetId, url: site.url, afterSnapshot: {} }),
        callBrowser({ action: 'close', targetId }),
        { recall: 'acc-intranet-[0-9a-f-]{36}' },
      ));
      await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
      sessionId = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
      const reply = page.locator('.msg-stream-items > :not([data-message-placeholder])').last();
      await reply.getByText(marker, { exact: true }).waitFor({ timeout: 110_000 });
      await waitSessionIdle(page, sessionId, 20_000);
    } finally {
      try {
        if (sessionId) await deleteSession(page, sessionId);
      } finally {
        await site.close();
        await page.evaluate((state) => state.isOverride
          ? window.electronAPI.browserBackend.setKind(state.active)
          : window.electronAPI.browserBackend.reset(), originalBackend);
      }
    }
  });
}

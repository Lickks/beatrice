import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { randomUUID } from 'node:crypto';
import {
  acc, after, app, before, chooseEngine, chooseModel, choosePermission, currentEngine,
  deleteSession, detach, ensureFixtureProject, fake, node, openNewDraftForProject, sendChatMessage,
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

test(acc.case('D-2295', '一次浏览器调用打开页面、筛选并读取结果'), async () => {
  const marker = `acc-batch-${randomUUID()}`;
  const originalBackend = await page.evaluate(() => window.electronAPI.browserBackend.getState());
  const site = await serveHtml(`<label for="state">Status</label><select id="state"><option value="">All</option>
    <option value="open">Open</option></select><ul><li id="result">Unfiltered</li></ul>
    <script>document.querySelector('#state').addEventListener('change', (event) => {
      if (event.target.value === 'open') document.querySelector('#result').textContent = '${marker}';
    });</script>`);
  let sessionId;
  try {
    await page.evaluate(() => window.electronAPI.browserBackend.setKind('rsb-webview'));
    await openNewDraftForProject(page, project);
    await chooseEngine(page, 'Claude');
    await chooseModel(page, 'glm-5.3-flash');
    await choosePermission(page, '完全访问');
    const callBrowser = (args) => ({ tool: 'beatrice_browser__call_tool', input: { name: 'browser', args } });
    await sendChatMessage(page, fake(
      callBrowser({ action: 'batch', steps: [
        { action: 'open', url: site.url },
        { action: 'act', request: { kind: 'select', query: { css: '#state' }, values: ['open'] } },
        { action: 'extract', extract: { fields: { result: '#result' } } },
      ] }),
      { recall: 'acc-batch-[0-9a-f-]{36}' },
    ));
    await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
    sessionId = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
    await page.locator('.msg-stream-items > :not([data-message-placeholder])').last()
      .getByText(marker, { exact: true }).waitFor({ timeout: 110_000 });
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

for (const [engine, backend] of [['Claude', 'rsb-webview'], ['Codex', 'external']]) {
  test(acc.case('D-2361', `${engine} 把工作区原件选入网页后，由网页延迟读取`), async () => {
    const suffix = randomUUID();
    const name = `acc-upload-${suffix}.txt`;
    const marker = `acc-uploaded-${randomUUID()}`;
    const n = await node();
    const originalBackend = await page.evaluate(() => window.electronAPI.browserBackend.getState());
    let readback;
    const reads = new EventEmitter();
    const site = await serveHtml(`
      <input id="files" type="file"><button id="submit" type="button">读取原件</button>
      <script>
        document.querySelector('#submit').addEventListener('click', async () => {
          const file = document.querySelector('#files').files[0];
          if (!file) return;
          const query = new URLSearchParams({ name: file.name, content: await file.text() });
          await fetch('/uploaded?' + query);
          const result = document.createElement('p');
          result.id = 'read';
          result.textContent = '已读取';
          document.body.append(result);
        });
      </script>`, {
      onRequest(request) {
        const url = new URL(request.url, 'http://localhost');
        if (url.pathname !== '/uploaded') return;
        readback = { name: url.searchParams.get('name'), content: url.searchParams.get('content') };
        reads.emit('uploaded');
      },
    });
    let sessionId;
    try {
      await n.must('fs_write', { workspace: project, path: name, content: marker });
      await page.evaluate((kind) => window.electronAPI.browserBackend.setKind(kind), backend);
      await openNewDraftForProject(page, project);
      await chooseEngine(page, engine);
      if (engine === 'Claude') await chooseModel(page, 'glm-5.3-flash');
      await choosePermission(page, '完全访问');
      const browser = (args) => ({
        tool: 'mcp__beatrice_browser__call_tool',
        search: 'beatrice_browser call_tool',
        input: { name: 'browser', args },
      });
      const idField = backend === 'rsb-webview' ? 'tabId' : 'targetId';
      const targetId = `{{recall:"${idField}"\\s*:\\s*"([A-Za-z0-9_-]+)"}}`;
      await sendChatMessage(page, fake(
        browser({ action: 'open', url: site.url }),
        browser({ action: 'upload', targetId, element: '#files', workspacePaths: [name] }),
        browser({ action: 'act', targetId, request: { kind: 'evaluate', fn: "() => document.querySelector('#submit').click()" } }),
        browser({ action: 'act', targetId, request: { kind: 'wait', selector: '#read' } }),
        browser({ action: 'close', targetId }),
        { text: 'OK' },
      ));
      await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
      sessionId = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
      if (!readback) await once(reads, 'uploaded', { signal: AbortSignal.timeout(90_000) });
      assert.deepEqual(readback, { name, content: marker });
      await waitSessionIdle(page, sessionId, 20_000);
    } finally {
      try {
        if (sessionId) await deleteSession(page, sessionId);
      } finally {
        await Promise.all([
          site.close(),
          n.must('fs_delete', { workspace: project, path: name }),
          page.evaluate((state) => state.isOverride
            ? window.electronAPI.browserBackend.setKind(state.active)
            : window.electronAPI.browserBackend.reset(), originalBackend),
        ]);
      }
    }
  });
}

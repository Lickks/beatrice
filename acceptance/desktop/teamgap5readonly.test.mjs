// Team · 只读渲染补齐（体验对齐 Multica 第五轮 · 桌面）：D-1596 评论里的裸任务编号变任务提及；D-1597 代码、链接、网址里的编号不动；
// D-1599 表格展开大窗（排序 / 筛选 / 复制 CSV 与 Markdown）；D-1600 mermaid 大图导出 PNG / SVG / .mmd。
// 下载会弹系统「另存为」，驱动不了，所以把 <a>.click 换成记录下载名和内容的桩，只验文件名和内容；剪贴板同样用桩接住写入的文字。
// 团队空间、任务、评论经控制面对外接口准备，收尾删空间。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, press, test, USER } from './desktop.mjs';

let page;
let me;
const cleanups = [];

async function api(method, path, { token = me?.token, body } = {}) {
  const res = await fetch(`${CP_URL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error(`${method} ${path} 失败: ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
  return json.result;
}

async function login(username, password) {
  const r = await api('POST', '/auth/login', { token: null, body: { username, password } });
  return { token: String(r.node_token), userId: String(r.user.id) };
}

async function createSpace() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name, issue_prefix: 'ACC' } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

const createIssue = (space, body) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });

async function until(pred, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(300);
  }
  assert.fail(label);
}

async function commentOn(space, content) {
  const issue = await createIssue(space, {});
  const sent = await api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content } });
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
  return { issue, body: page.locator(`[data-comment-content="${sent.id}"]`) };
}

before(async () => {
  ({ page } = await app());
  me = await login(USER, PASSWORD);
});
after(async () => {
  const errors = [];
  for (const fn of cleanups) {
    try {
      await fn();
    } catch (error) {
      errors.push(error);
    }
  }
  try {
    if (page) await go(page, '#/cc-agent');
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾失败');
});

test(acc.case('D-1596', '评论里写裸任务编号：查得到的变任务提及（显示编号、点开进那条任务），查不到的和行内代码里的原样是文字'), async () => {
  const space = await createSpace();
  const other = await createIssue(space, {});
  const { body } = await commentOn(space, `见 ${other.identifier}，还有 ACC-9999，以及 \`${other.identifier}\``);

  const chips = body.locator('[data-mention="issue"]');
  await chips.first().waitFor();
  assert.equal(await chips.count(), 1, '只该有一个任务提及（行内代码里的不动）');
  assert.ok((await chips.first().innerText()).includes(other.identifier), '提及里没有编号');
  assert.ok((await body.innerText()).includes('ACC-9999'), '查不到的编号该原样留着');
  assert.equal(await body.locator('code').filter({ hasText: other.identifier }).count(), 1, '行内代码被改了');
  await press(chips.first());
  await until(async () => page.url().includes(`/issues/${other.id}`), '点提及没进那条任务');
});

test(acc.case('D-1597', '评论里代码围栏、Markdown 链接、网址、文件名里的任务编号不变成提及'), async () => {
  const space = await createSpace();
  const other = await createIssue(space, {});
  const id = other.identifier;
  const { body } = await commentOn(space, `\`\`\`\n${id}\n\`\`\`\n\n[${id}](https://example.com/x) https://example.com/${id} ${id}.ts`);

  await body.locator('pre').waitFor();
  await page.waitForTimeout(1500); // 给编号查询留出返回的时间
  assert.equal(await body.locator('[data-mention="issue"]').count(), 0, '代码、链接、网址、文件名里的编号被换成了提及');
});

test(acc.case('D-1599', '评论里的表格：悬停出「展开表格」，大窗里点表头排序（数字按数值、空值最后）、筛选行、复制为 CSV / Markdown、Esc 关'), async () => {
  const space = await createSpace();
  const { body } = await commentOn(space, '| 名称 | 数量 |\n| --- | --- |\n| acc-b | 10 |\n| acc-a | 9 |\n| acc-c |  |\n| acc-d | 2 |');
  await page.evaluate(() => {
    window.__copied = [];
    navigator.clipboard.writeText = async (text) => void window.__copied.push(text);
  });

  await body.locator('table').first().hover();
  await press(body.getByRole('button', { name: '展开表格', exact: true }));
  const dialog = page.getByRole('dialog', { name: '表格' });
  await dialog.waitFor();
  const names = () => dialog.locator('tbody tr').evaluateAll((rows) => rows.map((r) => r.children[1].textContent));
  assert.deepEqual(await names(), ['acc-b', 'acc-a', 'acc-c', 'acc-d']);
  await press(dialog.getByRole('button', { name: /数量/ }));
  assert.deepEqual(await names(), ['acc-d', 'acc-a', 'acc-b', 'acc-c'], '升序该是 2、9、10、空');
  await press(dialog.getByRole('button', { name: /数量/ }));
  assert.deepEqual(await names(), ['acc-b', 'acc-a', 'acc-d', 'acc-c'], '降序空值仍在最后');

  await dialog.getByRole('searchbox', { name: '筛选行' }).fill('ACC-A');
  assert.deepEqual(await names(), ['acc-a']);
  await dialog.getByRole('searchbox', { name: '筛选行' }).fill('不存在');
  await dialog.getByText('没有匹配的行').waitFor();
  await press(dialog.getByRole('button', { name: '清除筛选', exact: true }));
  assert.equal((await names()).length, 4);

  await press(dialog.getByRole('button', { name: '复制为 CSV', exact: true }));
  await press(dialog.getByRole('button', { name: '复制为 Markdown', exact: true }));
  const copied = await page.evaluate(() => window.__copied);
  assert.equal(copied[0], '名称,数量\nacc-b,10\nacc-a,9\nacc-c,\nacc-d,2');
  assert.equal(copied[1], '| 名称 | 数量 |\n| --- | --- |\n| acc-b | 10 |\n| acc-a | 9 |\n| acc-c |  |\n| acc-d | 2 |');

  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
});

test(acc.case('D-1600', '评论里的 mermaid 图：放大后工具条有「导出」，菜单里 PNG / SVG / .mmd 三项，各自下载的文件名和内容正确'), async () => {
  const space = await createSpace();
  const { body } = await commentOn(space, '```mermaid\ngraph TD; A-->B\n```');
  await page.evaluate(() => {
    window.__downloads = [];
    HTMLAnchorElement.prototype.click = function () {
      const { download, href } = this;
      window.__downloads.push(fetch(href).then(async (r) => { const b = await r.blob(); return { download, type: b.type, size: b.size, text: await b.text().catch(() => '') }; }));
    };
  });

  await body.locator('svg').first().waitFor({ timeout: 30_000 });
  await press(body.getByRole('button', { name: '放大', exact: true }));
  const menu = async () => {
    await press(page.getByRole('button', { name: '导出', exact: true }));
    await page.getByRole('menuitem', { name: '下载 PNG', exact: true }).waitFor();
  };
  await menu();
  assert.equal(await page.getByRole('menuitem').count(), 3);
  await press(page.getByRole('menuitem', { name: '下载 .mmd', exact: true }));
  await menu();
  await press(page.getByRole('menuitem', { name: '下载 SVG', exact: true }));
  await menu();
  await press(page.getByRole('menuitem', { name: '下载 PNG', exact: true }));

  const files = await until(async () => {
    const got = await page.evaluate(() => Promise.all(window.__downloads));
    return got.length === 3 ? got : null;
  }, '三种导出没都下载出文件');
  const by = (ext) => files.find((f) => f.download.endsWith(ext));
  assert.equal(by('.mmd').text, 'graph TD; A-->B');
  assert.ok(by('.svg').text.includes('<svg') && by('.svg').text.includes('xmlns="http://www.w3.org/2000/svg"'), 'SVG 内容不对');
  assert.equal(by('.png').type, 'image/png');
  assert.ok(by('.png').size > 100, 'PNG 是空的');
});

// Team · 体验对齐 Multica 第五轮 · 描述编辑器的代码块与公式（桌面）：D-1608 ~ D-1619。
// D-1608 代码块头里的语言（显示、可改）；D-1609 语法高亮（按语言上色、边打边更新）；D-1610 / D-1611 mermaid 块预览与源码切换；
// D-1612 / D-1613 html 块在隔离页里预览（sandbox 只给 allow-scripts）与全屏；D-1614 ~ D-1617 行内 / 整块公式、价格不当公式；
// D-1618 重开任务公式与代码块还在、Markdown 不变；D-1619 公式改空即删除。
// 团队空间、任务经控制面对外接口准备，收尾删团队空间。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, test, USER } from './desktop.mjs';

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
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

const createIssue = (space, body) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });
const getIssue = (issue) => api('GET', `/team/v1/issues/${issue.id}`);

async function until(pred, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(250);
  }
  assert.fail(label);
}

async function openIssue(space, issue) {
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
}

const descEditor = () => page.getByRole('textbox', { name: '添加描述（支持 Markdown）…', exact: true });

/** 点进描述，光标放到末尾 */
async function focusDescription() {
  await descEditor().waitFor();
  await descEditor().click();
  await page.keyboard.press('Control+End');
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


const langInput = () => descEditor().locator('input[aria-label="语言"]');

test(acc.case('D-1608', '描述里的 ```js 代码块：右上角块头显示语言「js」；把语言改成 python 回车 → 存下来围栏是 ```python，清空语言 → 围栏回到 ```'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '```js\nconst a = 1;\n```' });
  await openIssue(space, issue);
  await langInput().waitFor();
  assert.equal(await langInput().inputValue(), 'js', '块头没显示语言');
  await langInput().fill('python');
  await langInput().press('Enter');
  await until(async () => (await getIssue(issue)).description === '```python\nconst a = 1;\n```', '改语言后服务端围栏不是 ```python', 6_000);
  await langInput().fill('');
  await langInput().press('Enter');
  await until(async () => (await getIssue(issue)).description === '```\nconst a = 1;\n```', '清空语言后服务端围栏没回到 ```', 6_000);
  assert.equal(await descEditor().locator('pre').innerText(), 'const a = 1;', '改语言动了代码本身');
});

test(acc.case('D-1609', '描述里 ```js 代码块有语法高亮（const 是关键字配色、字符串另一种配色）；在块末尾接着打 let b = "x" → 新打的 let 也当场上色；语言清空后没有任何配色'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '```js\nconst a = 1;\n```' });
  await openIssue(space, issue);
  await descEditor().locator('pre .hljs-keyword').first().waitFor();
  assert.equal(await descEditor().locator('pre .hljs-keyword').first().innerText(), 'const');
  assert.ok(await descEditor().locator('pre .hljs-number').count(), '数字没上色');
  await descEditor().locator('pre code').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('let b = "x";');
  await until(async () => (await descEditor().locator('pre .hljs-keyword').allInnerTexts()).includes('let'), '新打的 let 没上色', 6_000);
  assert.ok(await descEditor().locator('pre .hljs-string').count(), '字符串没上色');
  await langInput().fill('');
  await langInput().press('Enter');
  await until(async () => (await descEditor().locator('pre [class*="hljs-"]').count()) === 0, '语言清空后还有配色', 6_000);
});

test(acc.case('D-1610', '描述里 ```mermaid 流程图：块上方当场画出图（有 svg），源码还在下面；点「显示源码」→ 图收起，再点「显示预览」→ 图回来；存下来的 Markdown 不变'), async () => {
  const space = await createSpace();
  const md = '```mermaid\ngraph TD\n  A[开始] --> B[结束]\n```';
  const issue = await createIssue(space, { description: md });
  await openIssue(space, issue);
  const preview = descEditor().locator('[data-code-preview="mermaid"]');
  await preview.locator('svg').first().waitFor({ timeout: 20_000 });
  assert.match(await descEditor().locator('pre').innerText(), /graph TD/, '预览打开时源码不见了');
  await descEditor().getByRole('button', { name: '显示源码', exact: true }).click();
  assert.equal(await preview.count(), 0, '点「显示源码」后图还在');
  await descEditor().getByRole('button', { name: '显示预览', exact: true }).click();
  await preview.locator('svg').first().waitFor({ timeout: 20_000 });
  assert.equal((await getIssue(issue)).description, md, '切换预览动了描述');
});

test(acc.case('D-1611', 'mermaid 块里把「结束」改成「完成」→ 停笔后上方的图跟着变（图里文字是「完成」），服务端描述同步'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '```mermaid\ngraph TD\n  A[开始] --> B[结束]\n```' });
  await openIssue(space, issue);
  await descEditor().locator('[data-code-preview="mermaid"] svg').first().waitFor({ timeout: 20_000 });
  await descEditor().locator('pre code').click();
  await page.keyboard.press('Control+Home');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowLeft'); // 「结束」后、「]」前
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Backspace');
  await page.keyboard.type('完成');
  await until(async () => (await getIssue(issue)).description.includes('B[完成]'), '服务端描述没改成「完成」', 6_000);
  await until(async () => (await descEditor().locator('[data-code-preview="mermaid"] svg').first().textContent().catch(() => '')).includes('完成'), '图没跟着变', 15_000);
});

test(acc.case('D-1612', '描述里 ```html 块：上方是隔离预览页（iframe 的 sandbox 恰为 allow-scripts、不含 allow-same-origin，地址是 cindy-mcp-app://），预览里 <p id="x"> 的文字可见；源码被收起；点「显示源码」→ 预览收起、源码出现；存下来的 Markdown 不变'), async () => {
  const space = await createSpace();
  const md = '```html\n<p id="x">acc 你好</p>\n```';
  const issue = await createIssue(space, { description: md });
  await openIssue(space, issue);
  const frame = descEditor().locator('[data-code-preview="html"] iframe');
  await frame.waitFor({ timeout: 15_000 });
  assert.equal(await frame.getAttribute('sandbox'), 'allow-scripts', 'sandbox 不是只有 allow-scripts');
  assert.match((await frame.getAttribute('src')) ?? '', /^cindy-mcp-app:\/\//, 'iframe 不是隔离协议页');
  await until(async () => (await page.frames().find((f) => f.url().startsWith('cindy-mcp-app://'))?.locator('#x').innerText().catch(() => '')) === 'acc 你好', '预览页里没渲染出文字', 15_000);
  assert.equal(await descEditor().locator('pre').isVisible(), false, '预览打开时源码还占着版面');
  await descEditor().getByRole('button', { name: '显示源码', exact: true }).click();
  assert.equal(await descEditor().locator('[data-code-preview="html"]').count(), 0, '点「显示源码」后预览还在');
  assert.ok(await descEditor().locator('pre').isVisible(), '源码没出来');
  assert.equal((await getIssue(issue)).description, md, '切换预览动了描述');
});

test(acc.case('D-1613', 'html 块点「全屏查看」→ 弹出全屏预览，里面同样是 sandbox=allow-scripts 的隔离页；关掉后回到编辑器'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '```html\n<h1>acc 全屏</h1>\n```' });
  await openIssue(space, issue);
  await descEditor().locator('[data-code-preview="html"] iframe').waitFor({ timeout: 15_000 });
  await descEditor().getByRole('button', { name: '全屏查看', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const frame = dialog.locator('iframe');
  await frame.waitFor({ timeout: 15_000 });
  assert.equal(await frame.getAttribute('sandbox'), 'allow-scripts');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  assert.ok(await descEditor().isVisible());
});

test(acc.case('D-1614', '描述里输入「勾股 $x^2$」→ 收尾的 $ 一打就变成公式（KaTeX 渲染，页面上没有原始 $ 符号）；停笔后服务端描述是「勾股 $x^2$」'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '' });
  await openIssue(space, issue);
  await focusDescription();
  await page.keyboard.type('勾股 $x^2$');
  await descEditor().locator('[data-math="inline"] .katex').waitFor();
  assert.equal(await descEditor().locator('[data-math="inline"]').count(), 1);
  assert.ok(!(await descEditor().innerText()).includes('$'), '编辑器里还露着 $ 符号');
  await until(async () => (await getIssue(issue)).description === '勾股 $x^2$', '服务端描述不是「勾股 $x^2$」', 6_000);
});

test(acc.case('D-1615', '描述里已有 $a$：点公式 → 变成源码输入框（内容 a）；改成 b+c 回车 → 公式更新，服务端描述 $b+c$；Esc 放弃修改'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '行内 $a$ 公式' });
  await openIssue(space, issue);
  const math = descEditor().locator('[data-math="inline"]');
  await math.locator('.katex').waitFor();
  await math.getByRole('button', { name: '编辑公式' }).click();
  const input = math.getByRole('textbox', { name: 'LaTeX 公式' });
  assert.equal(await input.inputValue(), 'a');
  await input.fill('b+c');
  await input.press('Enter');
  await until(async () => (await getIssue(issue)).description === '行内 $b+c$ 公式', '服务端描述没变成 $b+c$', 6_000);
  await math.locator('.katex').waitFor();
  await math.getByRole('button', { name: '编辑公式' }).click();
  await input.fill('zzz');
  await input.press('Escape');
  await math.locator('.katex').waitFor();
  await page.waitForTimeout(1500);
  assert.equal((await getIssue(issue)).description, '行内 $b+c$ 公式', 'Esc 没放弃修改');
});

test(acc.case('D-1616', '描述为空，输入「$$」回车 → 出现整块公式的源码框；输入 \\frac{a}{b} 后按 Ctrl+回车 → 居中渲染公式；服务端描述是「$$」「\\frac{a}{b}」「$$」三行'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '' });
  await openIssue(space, issue);
  await focusDescription();
  await page.keyboard.type('$$');
  await page.keyboard.press('Enter');
  const area = descEditor().locator('[data-math="block"] textarea');
  await area.waitFor();
  await page.keyboard.type('\\frac{a}{b}');
  await descEditor().locator('[data-math="block"] .katex-display').waitFor();
  await page.keyboard.press('Control+Enter');
  await descEditor().locator('[data-math="block"] .katex-display').waitFor();
  assert.equal(await area.count(), 0, '提交后源码框还在');
  await until(async () => (await getIssue(issue)).description === '$$\n\\frac{a}{b}\n$$', '服务端描述不是 $$ 三行', 6_000);
});

test(acc.case('D-1617', '描述「价格 $5 和 $10」打开任务 → 仍是普通文字，没有公式，编辑器里原样显示；在末尾接着打字，服务端描述里这段原样保留'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '价格 $5 和 $10' });
  await openIssue(space, issue);
  await descEditor().waitFor();
  assert.equal(await descEditor().locator('[data-math]').count(), 0, '价格被当成了公式');
  assert.match(await descEditor().innerText(), /价格 \$5 和 \$10/);
  await focusDescription();
  await page.keyboard.type('。');
  await until(async () => (await getIssue(issue)).description === '价格 $5 和 $10。', '服务端描述里价格被改了', 6_000);
});

test(acc.case('D-1618', '描述里同时有 python 代码块、$$ 整块公式、行内公式；离开任务页再回来 → 三样都在（有高亮、有公式渲染），没动手时服务端描述（含 revision）一字不变'), async () => {
  const space = await createSpace();
  const md = '```python\ndef f(x):\n    return x\n```\n\n$$\nE = mc^2\n$$\n\n行内 $a_1$ 在这';
  const issue = await createIssue(space, { description: md });
  await openIssue(space, issue);
  const check = async () => {
    await descEditor().locator('pre .hljs-keyword').first().waitFor();
    await descEditor().locator('[data-math="block"] .katex-display').waitFor();
    await descEditor().locator('[data-math="inline"] .katex').waitFor();
  };
  await check();
  await go(page, `#/team/${space.id}/issues`);
  await openIssue(space, issue);
  await check();
  await page.waitForTimeout(1500);
  const got = await getIssue(issue);
  assert.equal(got.description, md, '重开后描述变了');
  assert.equal(got.revision, issue.revision, '没动手却存了一次');
});

test(acc.case('D-1619', '描述里已有 $a$：点公式、清空源码回车 → 公式整个消失（不留空壳）；服务端描述不再含 $'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: '前 $a$ 后' });
  await openIssue(space, issue);
  const math = descEditor().locator('[data-math="inline"]');
  await math.locator('.katex').waitFor();
  await math.getByRole('button', { name: '编辑公式' }).click();
  const input = math.getByRole('textbox', { name: 'LaTeX 公式' });
  await input.fill('');
  await input.press('Enter');
  await descEditor().locator('[data-math]').waitFor({ state: 'detached' });
  await until(async () => !(await getIssue(issue)).description.includes('$'), '服务端描述还有 $', 6_000);
});

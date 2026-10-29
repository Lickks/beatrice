// Team · 性能 · 渲染（桌面）：D-1830 评论草稿切走回来都在；D-1831 打完立刻刷新草稿不丢；D-1832 80 条评论下评论框打字不卡；
// D-1833 80 条评论下标题框打字不卡；D-1836 拖表头改列宽后宽度稳定。
// 团队空间、任务、评论经控制面对外接口准备，收尾删空间。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, press, test, USER } from './desktop.mjs';

let page;
let me;
const cleanups = [];
const COMMENTS = 80;
const LATENCY_P90_MS = 150;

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

const composer = () => page.getByRole('textbox', { name: /^写评论/ });
const titleBox = () => page.getByRole('textbox', { name: '标题', exact: true });

async function openIssue(space, issue) {
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await titleBox().waitFor();
}

async function issueWithComments(count) {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  for (let i = 0; i < count; i += 1) {
    await api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content: `acc-评论 ${i} ${'字'.repeat(60)}` } });
  }
  await openIssue(space, issue);
  return { space, issue };
}

/** 在 locator 里逐字打 text，量每次按键到下一帧画完的耗时，返回第 90 百分位（毫秒）。 */
async function typingP90(locator, text) {
  await locator.click();
  await page.evaluate(() => {
    window.__acc_lat = [];
    window.__acc_keydown = () => {
      const t = performance.now();
      requestAnimationFrame(() => setTimeout(() => window.__acc_lat.push(performance.now() - t), 0));
    };
    document.addEventListener('keydown', window.__acc_keydown, true);
  });
  let lat;
  try {
    await page.keyboard.type(text, { delay: 40 });
    await page.waitForTimeout(500);
  } finally {
    lat = await page.evaluate(() => {
      document.removeEventListener('keydown', window.__acc_keydown, true);
      return window.__acc_lat;
    });
  }
  assert.ok(lat.length >= text.length - 2, `只量到 ${lat.length} 次按键`);
  lat.sort((a, b) => a - b);
  return lat[Math.floor(lat.length * 0.9)];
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

test(acc.case('D-1830', '任务页新评论框打字，不等停顿就切走再回来，字都在'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  await openIssue(space, issue);
  await composer().click();
  await page.keyboard.type('acc-切走草稿');
  await go(page, `#/team/${space.id}/employees`);
  await openIssue(space, issue);
  await until(async () => (await composer().textContent()).includes('acc-切走草稿'), '切走再回来后评论草稿没了');
});

test(acc.case('D-1831', '任务页新评论框打完立刻刷新，草稿一个字不少'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  await openIssue(space, issue);
  await composer().click();
  await page.keyboard.type('acc-刷新草稿');
  await page.reload();
  await composer().waitFor();
  await until(async () => (await composer().textContent()).includes('acc-刷新草稿'), '刷新后评论草稿丢了或缺字');
});

test(acc.case('D-1832', `${COMMENTS} 条评论下新评论框连续打字，按键到出字的第 90 百分位 ≤ ${LATENCY_P90_MS}ms`), async () => {
  await issueWithComments(COMMENTS);
  const p90 = await typingP90(composer(), 'acc-打字不卡测试一二三四五');
  assert.ok(p90 <= LATENCY_P90_MS, `评论框打字 p90 = ${p90.toFixed(0)}ms`);
});

test(acc.case('D-1833', `${COMMENTS} 条评论下标题框连续打字不卡，失焦后标题存上，刷新仍在`), async () => {
  const { issue } = await issueWithComments(COMMENTS);
  const p90 = await typingP90(titleBox(), 'acc-新标题测试一二三四五六');
  assert.ok(p90 <= LATENCY_P90_MS, `标题框打字 p90 = ${p90.toFixed(0)}ms`);
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  const typed = await titleBox().inputValue();
  await until(async () => (await api('GET', `/team/v1/issues/${issue.id}`)).title === typed, '标题没有存到服务端');
  await page.reload();
  await titleBox().waitFor();
  assert.equal(await titleBox().inputValue(), typed, '刷新后标题不是新的');
});

test(acc.case('D-1836', '表格视图拖「状态」列表头右缘改列宽，松手后宽度稳定'), async () => {
  const space = await createSpace();
  await createIssue(space, { title: 'acc-width' });
  await go(page, `#/team/${space.id}/issues`);
  await page.getByRole('button', { name: /^视图：/ }).click();
  await press(page.getByRole('menuitemradio', { name: '表格', exact: true }));
  const table = page.getByRole('table', { name: '表格' });
  await table.waitFor();
  const status = table.locator('th[data-column="status"]');
  const before = (await status.boundingBox()).width;
  const edge = await status.getByRole('separator').boundingBox();
  await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
  await page.mouse.down();
  await page.mouse.move(edge.x + 80, edge.y + edge.height / 2, { steps: 8 });
  await page.mouse.up();
  const after = (await status.boundingBox()).width;
  assert.ok(after > before + 40, `列宽只从 ${before} 变到 ${after}`);
  await page.waitForTimeout(500);
  const settled = (await status.boundingBox()).width;
  assert.ok(Math.abs(settled - after) < 2, `松手后列宽从 ${after} 又变成 ${settled}`);
});

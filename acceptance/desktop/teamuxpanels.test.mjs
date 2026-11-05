// Team · 交互细节对齐 Multica · 侧栏与列表（桌面）：D-1888 收件箱列表栏可拖宽、记住、双击还原；D-1889 对话页会话列表栏同；
// D-1890 项目详情属性栏同；D-1891 收件箱列表切走再回来，滚动位置不丢。
// 团队空间、项目、任务经控制面对外接口准备；临时号替我「收到通知」；收尾删团队空间、临时号，并清掉用例拖过的栏宽（本机存储里的键）。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, test, USER } from './desktop.mjs';

let page;
let me;
let other;
const cleanups = [];
/** 用例会拖宽的几个栏在本机存储里的键：开头清掉保证从默认宽度起步，收尾清掉不把拖过的宽度留给用户 */
const WIDTH_KEYS = ['team.listWidth', 'team.inbox.listWidth', 'team.chat.listWidth', 'team.projectAsideWidth'];
const NOTICES = 30;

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

/** 临时号：在 acc- 空间里替我「收到通知」（别人指派任务给我，收件箱才有行）。整个文件共用一个 */
async function tempUser() {
  if (other) return other;
  const username = accName('tmp').replace(/-/g, '_');
  const created = await admin('admin_operator_create', { username, display_name: username, node_id: 'node_a' });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: username });
  });
  other = await login(username, String(created.initial_password));
  return other;
}

async function createSpace() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

before(async () => {
  ({ page } = await app());
  me = await login(USER, PASSWORD);
});
after(async () => {
  const errors = [];
  for (const fn of cleanups.reverse()) {
    try {
      await fn();
    } catch (error) {
      errors.push(error);
    }
  }
  try {
    if (page) {
      await clearWidths();
      await go(page, '#/cc-agent');
    }
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾失败');
});

const clearWidths = () =>
  page.evaluate((keys) => keys.forEach((k) => localStorage.removeItem(k)), WIDTH_KEYS);

/** 先停在任务页（不挂被测的栏），清掉栏宽的本机记录，再进被测页：保证从默认宽度起步 */
async function openFresh(spaceId, path) {
  await go(page, `#/team/${spaceId}/issues`);
  await page.locator('aside[aria-label="团队导航"]').waitFor();
  await clearWidths();
  await go(page, `#/team/${spaceId}/${path}`);
}

const widthOf = (locator) => locator.evaluate((el) => el.getBoundingClientRect().width);

/** 在分隔条上按下、水平拖 dx 像素、松开（真实鼠标事件） */
async function drag(handle, dx) {
  const box = await handle.boundingBox();
  assert.ok(box, '分隔条没有位置（没渲染出来？）');
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y, { steps: 10 });
  await page.mouse.up();
}

/** 宽度在 timeout 内落到 expected±tol */
async function expectWidth(pane, expected, label, tol = 4) {
  const deadline = Date.now() + 3_000;
  let width;
  while (Date.now() < deadline) {
    width = await widthOf(pane);
    if (Math.abs(width - expected) <= tol) return;
    await page.waitForTimeout(100);
  }
  assert.fail(`${label}：宽度是 ${Math.round(width)}px，期望约 ${Math.round(expected)}px`);
}

/**
 * 拖宽三步：拖 dx → 宽度跟着变；切到任务页再回来 → 仍是拖过的宽度；双击分隔条 → 回到默认宽度。
 * handleId / paneOf：分隔条的 data-testid 和「被拖宽那一栏」的定位器。
 */
async function assertResizable(spaceId, path, handleId, paneOf, dx) {
  try {
    await openFresh(spaceId, path);
    const handle = page.getByTestId(handleId);
    await handle.waitFor({ timeout: 15_000 });
    const pane = paneOf();
    await page.waitForTimeout(500); // 等布局稳住（收起 / 展开的过渡）
    const base = await widthOf(pane);
    await drag(handle, dx);
    await expectWidth(pane, base + Math.abs(dx), '拖动后');

    await go(page, `#/team/${spaceId}/issues`);
    await page.locator('aside[aria-label="团队导航"]').waitFor();
    await go(page, `#/team/${spaceId}/${path}`);
    await page.getByTestId(handleId).waitFor({ timeout: 15_000 });
    await page.waitForTimeout(500);
    await expectWidth(paneOf(), base + Math.abs(dx), '切走再回来后');

    await page.getByTestId(handleId).dblclick();
    await expectWidth(paneOf(), base, '双击还原后', 1);
  } finally {
    await clearWidths();
  }
}

test(acc.case('D-1888', '收件箱把列表和详情之间的分隔条向右拖 100px → 列表变宽约 100px；切到任务页再回收件箱仍是拖过的宽度；双击分隔条 → 回到默认宽度'), async () => {
  const space = await createSpace();
  await assertResizable(space.id, 'inbox', 'inbox-list-resize', () => page.getByTestId('inbox-list-pane'), 100);
});

test(acc.case('D-1889', '对话页把会话列表右缘的分隔条向右拖 80px → 列表变宽约 80px；切到任务页再回对话页仍是拖过的宽度；双击分隔条 → 回到默认宽度'), async () => {
  const space = await createSpace();
  await assertResizable(space.id, 'chat', 'chat-list-resize', () => page.getByTestId('chat-list-pane'), 80);
});

test(acc.case('D-1890', '项目详情（窗口够宽、属性栏常驻）把属性栏左缘向左拖 60px → 属性栏变宽约 60px；切到任务页再回这个项目仍是拖过的宽度；双击拖柄 → 回到默认宽度'), async () => {
  const space = await createSpace();
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  // 属性栏被用户收起过就不常驻：先展开，收尾还原
  const hidden = await page.evaluate(() => localStorage.getItem('team.project.asideHidden'));
  await page.evaluate(() => localStorage.removeItem('team.project.asideHidden'));
  try {
    // 属性栏外层（被拖宽的那一块）= 拖柄的父元素；向左拖 = dx 取负
    await assertResizable(space.id, `projects/${project.id}`, 'aside-resize', () => page.getByTestId('aside-resize').locator('..'), -60);
  } finally {
    await page.evaluate((v) => (v === null ? localStorage.removeItem('team.project.asideHidden') : localStorage.setItem('team.project.asideHidden', v)), hidden);
  }
});

test(acc.case('D-1891', '收件箱有 30 条通知，列表滚到中间、点开其中一条，切到任务页再回收件箱 → 列表的滚动位置和离开时一致（相差不超过 30px）'), async () => {
  const helper = await tempUser();
  const space = await createSpace();
  await api('POST', `/team/v1/spaces/${space.id}/members`, { body: { user_id: helper.userId, role: 'member' } });
  for (let from = 0; from < NOTICES; from += 10) {
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        api('POST', `/team/v1/spaces/${space.id}/issues`, {
          token: helper.token,
          body: { title: `acc-通知 ${String(from + i).padStart(2, '0')}`, assignee_type: 'member', assignee_id: me.userId },
        }),
      ),
    );
  }
  const rows = page.getByTestId('inbox-row');
  /** 列表的滚动容器：从第一行往上找第一个能滚的祖先 */
  const scrollTop = () =>
    rows.first().evaluate((el) => {
      let node = el.parentElement;
      while (node && node.scrollHeight <= node.clientHeight) node = node.parentElement;
      return node ? node.scrollTop : -1;
    });
  await go(page, `#/team/${space.id}/issues`);
  await page.locator('aside[aria-label="团队导航"]').waitFor();
  await go(page, `#/team/${space.id}/inbox`);
  await rows.first().waitFor();
  const middle = await rows.first().evaluate((el) => {
    let node = el.parentElement;
    while (node && node.scrollHeight <= node.clientHeight) node = node.parentElement;
    if (!node) return -1;
    node.scrollTop = (node.scrollHeight - node.clientHeight) / 2;
    return node.scrollTop;
  });
  assert.ok(middle > 100, `30 条通知没有把列表撑到可滚动（滚到 ${middle}px）：窗口太高？`);
  await page.waitForTimeout(500); // 虚拟列表按新位置补画行
  await press(rows.nth(Math.floor((await rows.count()) / 2)));
  await page.waitForTimeout(500);
  const before = await scrollTop();
  assert.ok(before > 100, `点开一条后列表回到了顶部（${before}px）`);

  await go(page, `#/team/${space.id}/issues`);
  await page.locator('aside[aria-label="团队导航"]').waitFor();
  await go(page, `#/team/${space.id}/inbox`);
  await rows.first().waitFor();
  const deadline = Date.now() + 5_000;
  let after;
  for (;;) {
    after = await scrollTop();
    if (Math.abs(after - before) <= 30 || Date.now() > deadline) break;
    await page.waitForTimeout(100);
  }
  assert.ok(Math.abs(after - before) <= 30, `离开时滚动位置 ${Math.round(before)}px，回来后 ${Math.round(after)}px`);
});

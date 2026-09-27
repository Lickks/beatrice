// 桌面验收的最小驱动：附着本机 Beatrice-dev（app 从用户那份检出启动），只经界面操作、只看界面现象。
// 需要准备数据或独立核对结果时，经 lab 的对外接口（与 acceptance/lab 同一套入口），不读 app 内部状态。
import { createRequire } from 'node:module';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const APP_CHECKOUT = process.env.ACC_APP_CHECKOUT ?? 'D:/Document/项目管理系统/beatrice';
export const CDP_URL = process.env.ACC_CDP_URL ?? 'http://127.0.0.1:9222';
export const CP_URL = (process.env.ACC_CP_URL ?? 'http://10.0.9.227:8788').replace(/\/$/, '');
export const ADMIN_TOKEN = process.env.ACC_ADMIN_TOKEN ?? 'admin-docker-token';
export const USER = process.env.ACC_USER ?? 'marcus';
export const PASSWORD = process.env.ACC_PASSWORD ?? 'Z8fzqZy5GYxNN5GY';
export const NIGHTLY = process.env.ACC_NIGHTLY === '1';

const require = createRequire(path.join(APP_CHECKOUT, 'client', 'package.json'));
const { chromium } = require('playwright-core');

/** 用例编号标注：test(acc.case('D-01', '标题'), fn)。夜间档用 acc.nightly 包一层。 */
export const acc = {
  case: (id, title) => `${id} ${title}`,
  /** 夜间档用例：快档里显示为 skip，ACC_NIGHTLY=1 时才跑。 */
  nightly: (fn) => (NIGHTLY ? fn : undefined),
};

export function accName(kind) {
  return `acc-${kind}-${randomBytes(4).toString('hex')}`;
}

let shared;
/** 附着 dev 实例的主窗口。一个 CDP context 里有主界面、资源用量副窗口、语音浮层，按 URL 选主窗口。 */
export async function app() {
  if (shared) return shared;
  const browser = await chromium.connectOverCDP(CDP_URL);
  const pages = browser.contexts().flatMap((c) => c.pages());
  const page = pages.find((p) => /^http:\/\/localhost:\d+\/#\//.test(p.url()) || /^http:\/\/localhost:\d+\/?$/.test(p.url()));
  if (!page) throw new Error(`没找到 Beatrice 主窗口，当前页面: ${pages.map((p) => p.url()).join(', ')}`);
  page.setDefaultTimeout(15_000);
  shared = { browser, page };
  return shared;
}

/** 只断开 CDP，不关应用。 */
export async function detach() {
  if (!shared) return;
  const { browser } = shared;
  shared = undefined;
  await browser.close().catch(() => {});
}

/** 换页面改 hash，不用 page.goto（会重载整个 renderer）。 */
export async function go(page, hash) {
  await page.evaluate((h) => { location.hash = h; }, hash);
}

/** radix 菜单 / 弹窗常被相邻元素遮挡，.click() 会超时；按真实指针事件序列派发。 */
export async function press(locator) {
  await locator.waitFor({ state: 'visible' });
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
    await locator.dispatchEvent(type, { bubbles: true, button: 0 });
  }
}

// ── lab 对外接口：准备数据、独立核对 ─────────────────────────────────────────

async function http(method, url, { body, token } = {}) {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text || '{}'); } catch { json = { raw: text }; }
  return { status: res.status, body: json };
}

export async function admin(method, params = {}) {
  const r = await http('POST', `${CP_URL}/rpc`, { body: { method, params }, token: ADMIN_TOKEN });
  if (r.status !== 200 || r.body.error) throw new Error(`${method} 失败: ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
  return r.body.result;
}

/** marcus（或给定账号）在自己节点上的 RPC 客户端。 */
export async function node(username = USER, password = PASSWORD) {
  const r = await http('POST', `${CP_URL}/auth/login`, { body: { username, password } });
  if (r.status !== 200) throw new Error(`登录 ${username} 失败: ${r.status}`);
  const res = r.body.result ?? r.body;
  const url = String(res.node.url).replace(/\/$/, '');
  const token = String(res.node_token);
  return {
    url,
    token,
    async rpc(method, params = {}) {
      return http('POST', `${url}/rpc`, { body: { jsonrpc: '2.0', id: 1, method, params }, token });
    },
    async must(method, params = {}) {
      const x = await this.rpc(method, params);
      if (x.status !== 200 || x.body.error) throw new Error(`${method} 失败: ${x.status} ${JSON.stringify(x.body).slice(0, 300)}`);
      return x.body.result;
    },
  };
}

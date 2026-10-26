// 壁纸：D-62 选内置壁纸后整个应用背后出现，恢复默认回到「无」；D-63 可见度与模糊调完切页回来仍保持；
// D-401 Team 任务列表的吸顶分组头开壁纸时是玻璃底，不开壁纸时 Team 主区不透明。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, closeMenus, CP_URL, go, detach, PASSWORD, press, test, USER } from './desktop.mjs';

let page;
let original;
before(async () => {
  ({ page } = await app());
  // 壁纸是本机全局外观设置：开跑前记下原值，收尾按原值放回。
  original = await page.evaluate(() => window.electronAPI.appearanceSettings.getSync());
  assert.ok(original, '准备失败：读不到本机外观设置');
});
after(async () => {
  try {
    if (page && original) {
      await page.evaluate((o) => window.electronAPI.appearanceSettings.setPatch({
        wallpaperId: o.wallpaperId,
        wallpaperMotion: o.wallpaperMotion,
        wallpaperOverlay: o.wallpaperOverlay,
        wallpaperVisibility: o.wallpaperVisibility ?? null,
        wallpaperBlur: o.wallpaperBlur ?? null,
      }), original);
    }
  } finally {
    await detach();
  }
});

const SETTINGS = '#/settings?tab=general';
const SCENE = 'Beatrice · 蔷薇庭园';

const option = (name) => page.getByRole('radio', { name, exact: true });
const slider = (name) => page.getByRole('slider', { name, exact: true });
const htmlData = (key) => page.evaluate((k) => document.documentElement.dataset[k] ?? null, key);
const valueNow = async (name) => Number(await slider(name).getAttribute('aria-valuenow'));

async function openSettings() {
  await closeMenus(page);
  await go(page, SETTINGS);
  await option('无').waitFor();
}

async function waitFor(fn, expected, label) {
  const deadline = Date.now() + 10_000;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last === expected) return;
    await page.waitForTimeout(200);
  }
  assert.equal(last, expected, label);
}

test(acc.case('D-62', '选内置壁纸后整个应用背后出现，恢复默认回到「无」'), async () => {
  await openSettings();
  await option(SCENE).click();
  await waitFor(() => option(SCENE).getAttribute('aria-checked'), 'true', '点了蔷薇庭园却没有选中');
  await waitFor(() => htmlData('wallpaperActive'), 'true', '选了壁纸，应用背景没有切到壁纸');
  const image = await page.evaluate(() =>
    document.documentElement.style.getPropertyValue('--app-wallpaper-image'));
  assert.match(image, /cindy-window/, `壁纸图片不是蔷薇庭园：${image}`);

  // 切到别的页面，壁纸是整个应用的背景，不只在设置页。
  await go(page, '#/cc-agent/new');
  await waitFor(() => htmlData('wallpaperActive'), 'true', '离开设置页后壁纸消失了');
  await openSettings();
  assert.equal(await option(SCENE).getAttribute('aria-checked'), 'true', '回到设置后蔷薇庭园不是选中态');

  // 字体等设置项也有「恢复默认」，只点壁纸区里的那个。
  await page.locator('#settings-search-settings-appearance-wallpaper')
    .getByRole('button', { name: '恢复默认', exact: true }).click();
  await waitFor(() => option('无').getAttribute('aria-checked'), 'true', '恢复默认后没有回到「无」');
  await waitFor(() => htmlData('wallpaperActive'), null, '恢复默认后背景仍是壁纸');
});

test(acc.case('D-63', '壁纸可见度与模糊调完切页回来仍保持'), async () => {
  await openSettings();
  await option('无').click();
  await waitFor(async () => (await slider('壁纸模糊').getAttribute('data-disabled')) !== null, true,
    '选「无」时模糊滑杆仍可用');

  await option(SCENE).click();
  await waitFor(() => htmlData('wallpaperActive'), 'true', '选了壁纸，应用背景没有切到壁纸');
  await slider('壁纸可见度').focus();
  await page.keyboard.press('End');
  await slider('壁纸模糊').focus();
  await page.keyboard.press('Home');
  for (let i = 0; i < 3; i += 1) await page.keyboard.press('ArrowRight');
  await waitFor(() => valueNow('壁纸可见度'), 1, '可见度没有拉到 100%');
  await waitFor(() => valueNow('壁纸模糊'), 3, '模糊没有调到 3');
  await page.getByText('100%', { exact: true }).first().waitFor();
  await waitFor(() => htmlData('wallpaperBlur'), 'true', '模糊调到 3 后壁纸没有被模糊');

  await go(page, '#/cc-agent/new');
  await openSettings();
  await waitFor(() => valueNow('壁纸可见度'), 1, '切页回来可见度没保持 100%');
  await waitFor(() => valueNow('壁纸模糊'), 3, '切页回来模糊没保持 3');
  await waitFor(() => htmlData('wallpaperBlur'), 'true', '切页回来壁纸不再模糊');
});

/** 从页面内容区往上到 body，列出盖着不透明底色或底图的层（壁纸画在 body 底下，这些层会把它挡住）。 */
const opaqueLayers = (selector) => page.evaluate((sel) => {
  const el = document.querySelector(sel);
  if (!el) return null;
  const out = [];
  for (let n = el; n && n !== document.body; n = n.parentElement) {
    const cs = getComputedStyle(n);
    const bg = cs.backgroundColor;
    const clear = bg === 'transparent' || /(,|\/)\s*0\)$/.test(bg);
    if (!clear || cs.backgroundImage !== 'none') {
      out.push(`${n.tagName.toLowerCase()}[${n.getAttribute('data-testid') ?? n.className}] ${bg}`);
    }
  }
  return out;
}, selector);

test(acc.case('D-64', '新建任务页、插件页的内容区背后透出壁纸'), async () => {
  await openSettings();
  await option(SCENE).click();
  await waitFor(() => htmlData('wallpaperActive'), 'true', '选了壁纸，应用背景没有切到壁纸');

  for (const [hash, selector, label] of [
    ['#/cc-agent/new', '[data-testid="create-agent-main"]', '新建任务页'],
    ['#/plugins', '.plugin-management-layout-root main', '插件页'],
  ]) {
    await go(page, hash);
    await page.locator(selector).first().waitFor();
    assert.deepEqual(await opaqueLayers(selector), [], `${label}内容区背后有不透明的层挡住了壁纸`);
  }
});

/** 壁纸在设置的「外观」栏里 */
async function openAppearance() {
  await closeMenus(page);
  await go(page, SETTINGS);
  await press(page.getByRole('tab', { name: '外观' }).first());
  await option('无').waitFor();
}

async function api(method, path, { token, body } = {}) {
  const res = await fetch(`${CP_URL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error(`${method} ${path} 失败: ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
  return json.result;
}

test(acc.case('D-401', 'Team 任务列表的吸顶分组头开壁纸时是玻璃底，不开壁纸时 Team 主区不透明'), async () => {
  const { node_token: token } = await api('POST', '/auth/login', { body: { username: USER, password: PASSWORD } });
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  try {
    await api('POST', `/team/v1/spaces/${space.id}/issues`, { token, body: { title: accName('issue'), status: 'todo' } });
    await openAppearance();
    await option(SCENE).click();
    await waitFor(() => htmlData('wallpaperActive'), 'true', '选了壁纸，应用背景没有切到壁纸');
    await page.evaluate(() => window.electronAPI.appearanceSettings.setPatch({ wallpaperBlur: 3 }));
    await waitFor(() => htmlData('wallpaperBlur'), 'true', '模糊调到 3，壁纸没有模糊');

    await go(page, `#/team/${space.id}/issues`);
    const header = page.locator('main .sticky[class~="bg-[var(--surface)]"]').first();
    await header.waitFor();
    const style = await header.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { image: cs.backgroundImage, filter: cs.backdropFilter, color: cs.backgroundColor };
    });
    assert.equal(style.image, 'none', `吸顶分组头还贴着壁纸图片：${style.image}`);
    assert.match(style.filter, /blur\(/, `吸顶分组头背后没有模糊：${style.filter}`);
    assert.match(style.color, /(,|\/)\s*0?\.\d+\)$/, `吸顶分组头不是半透明底：${style.color}`);

    await openAppearance();
    await option('无').click();
    await waitFor(() => htmlData('wallpaperActive'), null, '选「无」后背景仍是壁纸');
    await go(page, `#/team/${space.id}/issues`);
    await header.waitFor();
    const mainBg = await page.locator('main').first().evaluate((el) => getComputedStyle(el).backgroundColor);
    assert.match(mainBg, /^rgb\(/, `不开壁纸时 Team 主区底色不是不透明的：${mainBg}`);
  } finally {
    await api('DELETE', `/team/v1/spaces/${space.id}`, { token });
  }
});

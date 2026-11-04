// Team · 设置与快捷键（补齐 Multica）：D-930 Team 快捷键在应用设置里能看能改；D-931 评论框跟随应用设置的发送键；
// D-932 个人资料的「关于你」和时区；D-1544 个人资料行内改名字；D-933 复制空间 URL、成员名册按名字搜。
// 团队空间、任务经控制面 /team/v1 对外接口准备，收尾删掉；改过的快捷键、发送键、个人资料都按原值放回。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, test, USER } from './desktop.mjs';

let page;
const cleanups = [];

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

async function login(username, password) {
  const r = await api('POST', '/auth/login', { body: { username, password } });
  return { token: String(r.node_token), userId: String(r.user.id) };
}

async function createSpace(token) {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`, { token }));
  return space;
}

before(async () => {
  ({ page } = await app());
});
after(async () => {
  const errors = [];
  for (const fn of cleanups.reverse()) {
    try { await fn(); } catch (error) { errors.push(error); }
  }
  try {
    if (page) await go(page, '#/cc-agent');
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾失败');
});

const hash = () => page.evaluate(() => location.hash);
const blur = () => page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());

async function until(pred, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(200);
  }
  assert.fail(label);
}

/** 应用设置·键盘快捷键里「团队」卡片的一行 */
function teamShortcutRow(label) {
  const group = page.getByRole('group', { name: '团队', exact: true });
  return group.locator('div.py-2').filter({ has: page.getByRole('button', { name: `修改 ${label} 的快捷键`, exact: true }) });
}

test(acc.case('D-930', 'Team 快捷键在应用设置里能看能改：改了新建任务的键后按新键开新建窗口，Ctrl+J 开关右下角对话'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  await go(page, '#/settings?tab=shortcuts');
  const expected = [['新建任务', 'C'], ['搜索', 'Ctrl+K'], ['打开或关闭对话', 'Ctrl+J'], ['打开或关闭右侧栏', 'Ctrl+/'],
    ['后退', 'Ctrl+['], ['前进', 'Ctrl+]'], ['搜索任务', '/'], ['归档通知', 'E'], ['前往收件箱', '未设置']];
  for (const [label, keys] of expected) {
    const text = await teamShortcutRow(label).innerText();
    assert.ok(text.includes(keys), `「团队」里「${label}」不是 ${keys}：${text}`);
  }

  const row = teamShortcutRow('新建任务');
  try {
    await press(row.getByRole('button', { name: '修改 新建任务 的快捷键', exact: true }));
    await row.getByText('按下新快捷键…', { exact: true }).waitFor();
    await page.keyboard.press('n');
    await until(async () => (await row.innerText()).includes('N'), '新建任务的快捷键没变成 N');

    await go(page, `#/team/${space.id}/issues`);
    await page.getByRole('main').getByRole('button', { name: '新建任务', exact: true }).waitFor();
    await blur();
    await page.keyboard.press('c');
    await page.waitForTimeout(800);
    assert.equal(await page.getByRole('dialog', { name: '新建任务' }).count(), 0, '改绑后按 C 还会开新建任务');
    await page.keyboard.press('n');
    await page.getByRole('dialog', { name: '新建任务' }).waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('dialog', { name: '新建任务' }).waitFor({ state: 'detached' });

    const floating = page.locator('[data-floating-chat="panel"], [data-floating-chat="drawer"]');
    await blur();
    await page.keyboard.press('Control+j');
    await floating.waitFor();
    assert.ok((await hash()).startsWith(`#/team/${space.id}/issues`), '按 Ctrl+J 不该换页');
    await page.keyboard.press('Control+j');
    await floating.waitFor({ state: 'detached' });
  } finally {
    await go(page, '#/settings?tab=shortcuts');
    const reset = row.getByRole('button', { name: '恢复默认', exact: true });
    if (await reset.count()) await press(reset);
    await until(async () => (await row.innerText()).includes('C'), '新建任务的快捷键没恢复成 C');
  }
});

test(acc.case('D-931', '评论框跟随应用设置的发送键：Enter 发送；改成 Ctrl+Enter 后 Enter 换行、Ctrl+Enter 发送'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token: me.token, body: { title: accName('send') } });
  const comments = async () => (await api('GET', `/team/v1/issues/${issue.id}/comments`, { token: me.token })).map((c) => c.content);
  const toggle = page.getByRole('switch', { name: '使用 Ctrl+Enter 发送消息', exact: true });
  const setModifier = async (on) => {
    await go(page, '#/settings?tab=general');
    if ((await toggle.getAttribute('aria-checked')) !== String(on)) await press(toggle);
    await until(async () => (await toggle.getAttribute('aria-checked')) === String(on), '发送键开关没切过去');
  };
  await go(page, '#/settings?tab=general');
  const original = (await toggle.getAttribute('aria-checked')) === 'true';
  try {
    await setModifier(false);
    await go(page, `#/team/${space.id}/issues/${issue.id}`);
    const composer = page.getByRole('textbox', { name: /^写评论/ });
    await seen(page.getByRole('textbox', { name: /Enter 发送/ }), '评论框占位里没写发送键');
    await composer.pressSequentially('acc-甲');
    await composer.press('Enter');
    await until(async () => (await comments()).some((c) => c.includes('acc-甲')), '按 Enter 没把评论发出去');

    await setModifier(true);
    await go(page, `#/team/${space.id}/issues/${issue.id}`);
    await seen(page.getByRole('textbox', { name: /Ctrl\+Enter 发送/ }), '评论框占位没改成 Ctrl+Enter 发送');
    await composer.pressSequentially('acc-乙');
    await composer.press('Enter');
    await page.waitForTimeout(1500);
    assert.ok(!(await comments()).some((c) => c.includes('acc-乙')), '改成 Ctrl+Enter 后按 Enter 还是发出去了');
    await composer.press('Control+Enter');
    await until(async () => (await comments()).some((c) => c.includes('acc-乙')), '按 Ctrl+Enter 没把评论发出去');
  } finally {
    await setModifier(original);
  }
});

test(acc.case('D-932', '个人资料：写「关于你」失焦保存，选时区后新建自动化默认用它，改回跟随系统'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const original = await api('GET', '/team/v1/me', { token: me.token });
  const about = page.getByRole('textbox', { name: '关于你', exact: true });
  const zone = page.getByRole('button', { name: '时区', exact: true });
  const text = `${accName('about')} 后端工程师`;
  await go(page, `#/team/${space.id}/settings?tab=profile`);
  await page.getByRole('heading', { name: '个人资料', exact: true }).waitFor();
  try {
    await about.fill(text);
    await blur();
    await until(async () => (await api('GET', '/team/v1/me', { token: me.token })).profile_description === text, '「关于你」失焦后没保存到服务端');
    await about.fill('x'.repeat(2001));
    await seen(page.getByText(/资料过长（最多 2000 字符/), '超过 2000 字没有提示');
    await about.fill(text);

    await press(zone);
    const list = page.getByRole('listbox', { name: '时区' });
    await press(list.getByRole('option', { name: /Asia\/Tokyo/ }).first());
    await until(async () => (await api('GET', '/team/v1/me', { token: me.token })).timezone === 'Asia/Tokyo', '时区没保存到服务端');
    assert.ok((await zone.innerText()).includes('东京'), `时区按钮没显示东京：${await zone.innerText()}`);

    await go(page, `#/team/${space.id}/autopilots`);
    await press(page.getByRole('button', { name: '新建自动化', exact: true }));
    const dialog = page.getByRole('dialog', { name: '新建自动化' });
    const zoneText = await dialog.getByRole('button', { name: '时区', exact: true }).innerText();
    assert.ok(zoneText.includes('东京') && zoneText.includes('GMT+9'), `新建自动化默认时区不是个人资料里的东京：${zoneText}`);
    await page.keyboard.press('Escape');
  } finally {
    // 经界面放回：客户端缓存的时区偏好跟着变回去，后面的用例（如 D-367 默认上海）不受影响
    await go(page, `#/team/${space.id}/settings?tab=profile`);
    await about.fill(original.profile_description ?? '');
    await blur();
    await press(zone);
    await press(page.getByRole('listbox', { name: '时区' }).getByRole('option', { name: /^跟随系统/ }).first());
    await until(async () => {
      const now = await api('GET', '/team/v1/me', { token: me.token });
      return now.timezone === (original.timezone ?? '') && now.profile_description === (original.profile_description ?? '');
    }, '个人资料没放回原值');
  }
});

test(acc.case('D-1544', '个人资料页名字原地改：输入框里改名字回车就存，不开对话框；清空失焦不存、放回原样'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  const profile = () => api('GET', '/team/v1/me/profile', { token: me.token });
  const original = (await profile()).display_name;
  const box = page.getByRole('textbox', { name: '名字和头像', exact: true });
  const name = accName('name');
  await go(page, `#/team/${space.id}/settings?tab=profile`);
  await page.getByRole('heading', { name: '个人资料', exact: true }).waitFor();
  try {
    assert.equal(await page.getByRole('button', { name: '编辑', exact: true }).count(), 0, '个人资料页还有「编辑」按钮');
    assert.equal(await box.inputValue(), original, '名字输入框里不是当前名字');
    await box.fill(name);
    await box.press('Enter');
    await until(async () => (await profile()).display_name === name, '回车后新名字没存到服务端');
    assert.equal(await page.getByRole('dialog').count(), 0, '改名字弹出了对话框');
    await box.fill('');
    await blur();
    await until(async () => (await box.inputValue()) === name, '清空失焦后输入框没回到原名字');
    assert.equal((await profile()).display_name, name, '清空失焦把名字改成了空');
  } finally {
    await box.fill(original);
    await box.press('Enter');
    await until(async () => (await profile()).display_name === original, '名字没放回原来的');
  }
});

test(acc.case('D-933', '设置·通用复制空间 URL；设置·成员名册按名字搜'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  await go(page, `#/team/${space.id}/settings?tab=general`);
  await press(page.getByRole('button', { name: '复制 URL', exact: true }));
  await seen(page.getByText('已复制 URL', { exact: true }), '点复制没有提示已复制');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), space.slug, '剪贴板里不是空间 URL');

  await go(page, `#/team/${space.id}/settings?tab=members`);
  const search = page.getByRole('textbox', { name: '按名字搜索成员', exact: true });
  const mine = page.getByRole('row').filter({ hasText: '（你）' });
  await mine.waitFor();
  await search.fill(USER.slice(0, 3));
  await mine.waitFor();
  await search.fill(accName('nobody'));
  await mine.waitFor({ state: 'detached' });
  await seen(page.getByText('没有匹配的成员。', { exact: true }), '搜不到时没有提示');
  await search.fill('');
  await mine.waitFor();
});

test(acc.case('D-2012', '团队设置·偏好设置底部「运行」分区显示中文：说明「数字员工运行失败后的自动处理方式。」，下面是「额度恢复后自动重试」开关；页上没有原始键名 settings.run.title / settings.run.description'), async () => {
  const me = await login(USER, PASSWORD);
  const space = await createSpace(me.token);
  await go(page, `#/team/${space.id}/settings?tab=preferences`);
  await seen(page.getByText('数字员工运行失败后的自动处理方式。', { exact: true }), '偏好设置「运行」分区说明没显示中文');
  await seen(page.getByRole('switch', { name: '额度恢复后自动重试', exact: true }), '「额度恢复后自动重试」开关没出现');
  assert.equal(await page.getByText('settings.run.title', { exact: true }).count(), 0, '分区标题仍是原始键名 settings.run.title');
  assert.equal(await page.getByText('settings.run.description', { exact: true }).count(), 0, '分区说明仍是原始键名 settings.run.description');
});

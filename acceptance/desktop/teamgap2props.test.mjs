// Team · 补齐 Multica · 自定义属性与新建任务字段（桌面）：D-1040 多行文本 / 多个链接属性；D-1041 偏好设置里配置新建任务对话框的字段。
// 团队空间、任务、属性经控制面 /team/v1 对外接口准备，收尾删掉团队空间；改过的本机偏好（localStorage）放回原值。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, test, USER } from './desktop.mjs';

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

const createIssue = (space, body = {}) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });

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

test(acc.case('D-1040', '自定义属性「多行文本」「多个链接」：设置里能建；任务详情里回车加条目、点 × 移除；链接不是 http(s) 开头被拦下'), async () => {
  const space = await createSpace();
  const props = () => api('GET', `/team/v1/spaces/${space.id}/properties`);
  await go(page, `#/settings?space=${space.id}&team=properties`);
  await press(page.getByRole('button', { name: '新建属性', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建属性' });
  await dialog.getByLabel('名称', { exact: true }).fill('acc-备注');
  await press(dialog.getByRole('combobox', { name: '类型', exact: true }));
  await press(page.getByRole('option', { name: '多行文本', exact: true }));
  await press(dialog.getByRole('button', { name: '创建', exact: true }));
  const row = page.getByRole('row').filter({ hasText: 'acc-备注' });
  await row.waitFor();
  await seen(row.getByText('多行文本', { exact: true }), '类型列不是「多行文本」');
  await until(async () => (await props()).some((p) => p.name === 'acc-备注' && p.type === 'multi_text'), '服务端没有这个多行文本属性');

  await press(page.getByRole('button', { name: '新建属性', exact: true }));
  await dialog.getByLabel('名称', { exact: true }).fill('acc-链接');
  await press(dialog.getByRole('combobox', { name: '类型', exact: true }));
  await press(page.getByRole('option', { name: '多个链接', exact: true }));
  await press(dialog.getByRole('button', { name: '创建', exact: true }));
  await page.getByRole('row').filter({ hasText: 'acc-链接' }).waitFor();
  const all = await until(async () => {
    const list = await props();
    return list.some((p) => p.name === 'acc-链接' && p.type === 'multi_url') ? list : null;
  }, '服务端没有这个多个链接属性');
  const noteId = all.find((p) => p.name === 'acc-备注').id;
  const linkId = all.find((p) => p.name === 'acc-链接').id;

  const issue = await createIssue(space);
  const value = async (id) => (await api('GET', `/team/v1/issues/${issue.id}`)).properties[id] ?? null;
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();

  // 没值的自定义属性不在属性栏里，从「添加字段」点出来后编辑框直接弹开
  await press(page.getByRole('button', { name: '添加字段', exact: true }));
  await press(page.getByRole('menuitem', { name: 'acc-备注', exact: true }));
  const note = page.getByRole('textbox', { name: 'acc-备注', exact: true });
  await note.fill('第一条');
  await note.press('Enter');
  await note.fill('第二条');
  await note.press('Enter');
  await until(async () => JSON.stringify(await value(noteId)) === JSON.stringify(['第一条', '第二条']), '回车添加的两条没存到服务端');
  await press(page.getByRole('button', { name: '移除 第一条', exact: true }));
  await until(async () => JSON.stringify(await value(noteId)) === JSON.stringify(['第二条']), '点 × 移除后服务端还是旧值');
  await page.keyboard.press('Escape');

  await press(page.getByRole('button', { name: '添加字段', exact: true }));
  await press(page.getByRole('menuitem', { name: 'acc-链接', exact: true }));
  const link = page.getByRole('textbox', { name: 'acc-链接', exact: true });
  await link.fill('ftp://acc.example.com');
  await link.press('Enter');
  await seen(page.getByRole('alert').filter({ hasText: '链接必须以 http:// 或 https:// 开头。' }), '非 http(s) 链接没有提示');
  assert.equal(await value(linkId), null, '被拦下的链接还是存进了服务端');
  await link.fill('https://acc.example.com/a');
  await link.press('Enter');
  await until(async () => JSON.stringify(await value(linkId)) === JSON.stringify(['https://acc.example.com/a']), 'http(s) 链接没存到服务端');
});

test(acc.case('D-1041', '设置·个人·偏好设置里取消勾选字段：新建任务对话框工具栏上不再常驻它，收进「⋯」，从「⋯」选它会直接打开选项；数字员工创建单独配'), async () => {
  const space = await createSpace();
  const key = `beatrice.team.createFields.${space.id}`;
  cleanups.push(() => page.evaluate((k) => localStorage.removeItem(k), key));
  await go(page, `#/settings?space=${space.id}&team=preferences`);
  const box = (field, mode) => page.getByRole('checkbox', { name: `${field} · ${mode}`, exact: true });
  await seen(box('优先级', '手动创建'), '偏好设置里没有「创建任务时显示的字段」');
  assert.ok(await box('优先级', '手动创建').isChecked(), '默认应该是全部勾上');
  await press(box('优先级', '手动创建'));
  await press(box('截止日期', '数字员工创建'));
  await until(async () => !(await box('优先级', '手动创建').isChecked()) && !(await box('截止日期', '数字员工创建').isChecked()), '取消勾选没有生效');
  assert.ok(await box('优先级', '数字员工创建').isChecked(), '数字员工创建的「优先级」没勾选却被取消了，两种创建方式应各存一份');

  await go(page, `#/team/${space.id}/issues`);
  await press(page.getByRole('main').getByRole('button', { name: '新建任务', exact: true }));
  const dialog = page.getByRole('dialog', { name: '新建任务' });
  await dialog.getByLabel('标题', { exact: true }).waitFor();
  assert.equal(await dialog.getByRole('button', { name: '优先级', exact: true }).count(), 0, '取消勾选后「优先级」还常驻在工具栏上');
  await seen(dialog.getByRole('button', { name: '状态', exact: true }), '没取消勾选的「状态」不见了');
  await press(dialog.getByRole('button', { name: '更多字段', exact: true }));
  await press(page.getByRole('menuitem', { name: '优先级', exact: true }));
  await seen(page.getByRole('option', { name: '高', exact: true }), '从「⋯」选「优先级」后没有直接打开选项');
  await press(page.getByRole('option', { name: '高', exact: true }));
  await seen(dialog.getByRole('button', { name: '优先级', exact: true }), '选了值之后「优先级」没有留在工具栏上');
  await page.keyboard.press('Escape');
});

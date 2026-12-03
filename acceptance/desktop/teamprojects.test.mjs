// D-303 工作流下拉只有一个 Default（中文界面叫「默认工作流」）。
// D-326 空项目「待办」列引导新建第一条任务。
// 团队空间、数字员工经控制面 /team/v1 对外接口准备，收尾整个删掉（项目、资源、上传的文件随之删除）。
import assert from 'node:assert/strict';

import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, TEAM_MODEL, test, USER, WEEKLY } from './desktop.mjs';

let page;
let me;
let space;
const cleanups = [];
const employees = [];

async function api(method, apiPath, { token = me?.token, body } = {}) {
  const res = await fetch(`${CP_URL}${apiPath}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error(`${method} ${apiPath} 失败: ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
  return json.result;
}

before(async () => {
  ({ page } = await app());
  const r = await api('POST', '/auth/login', { token: null, body: { username: USER, password: PASSWORD } });
  me = { token: String(r.node_token) };
  const name = accName('team');
  space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
});
after(async () => {
  const errors = [];
  for (const fn of cleanups.reverse()) {
    try { await fn(); } catch (error) { errors.push(error); }
  }
  for (const username of employees) {
    try {
      await admin('admin_operator_node_data_cleanup', { name: username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
      await admin('admin_operator_delete', { name: username });
    } catch (error) { errors.push(error); }
  }
  try {
    if (page) await go(page, '#/cc-agent');
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾失败');
});

const dialog = (title) => page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: title, exact: true }) });

test(acc.case('D-2293', '新建项目弹窗可用鼠标选私有并看见成员选择'), async () => {
  await go(page, `#/team/${space.id}/projects`);
  await press(page.getByRole('button', { name: '新建项目', exact: true }).first());
  await press(dialog('新建项目').getByRole('button', { name: '访问权限', exact: true }));
  const choices = page.getByRole('radiogroup', { name: '访问权限', exact: true });
  // Playwright 按实际命中区域点击。弹层在弹窗遮罩后面时这里会失败。
  await choices.getByText('仅项目成员', { exact: true }).click({ timeout: 8000 });
  assert.ok(await choices.getByRole('radio', { name: '仅项目成员', exact: true }).isChecked());
  await page.getByRole('button', { name: '添加成员', exact: true }).waitFor();
  await page.getByText('数字员工的所有者和运行发起人都在名单里，员工才能在这个项目中运行。').waitFor();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
});

async function openProject(project) {
  await go(page, `#/team/${space.id}/projects/${project.id}`);
  await page.getByRole('heading', { level: 2, name: new RegExp(project.title) }).waitFor();
}

test(acc.case('D-2353', '项目详情短名显示完整，超宽长名单行省略且切换入口位置稳定'), async () => {
  const base = `/team/v1/spaces/${space.id}/projects`;
  const short = await api('POST', base, { body: { title: 'acc-Beatrice' } });
  const long = await api('POST', base, { body: { title: `acc-${'ProjectTitle'.repeat(20)}` } });
  const row = page.getByTestId('project-title-row');
  const switcher = row.getByRole('button', { name: '切换项目', exact: true });
  const button = (project) => row.getByRole('button', { name: project.title, exact: true });
  const measure = (locator) => locator.evaluate((element) => ({
    width: element.clientWidth,
    contentWidth: element.scrollWidth,
    height: element.getBoundingClientRect().height,
    overflow: getComputedStyle(element).textOverflow,
    overflowX: getComputedStyle(element).overflowX,
    whiteSpace: getComputedStyle(element).whiteSpace,
  }));

  await openProject(short);
  const shortSize = await measure(button(short));
  const expectedWidth = await page.evaluate(() => 18 * parseFloat(getComputedStyle(document.documentElement).fontSize));
  assert.ok(Math.abs(shortSize.width - expectedWidth) < 1, '桌面默认窗口预留 18rem 标题位');
  assert.equal(shortSize.width, shortSize.contentWidth, '短名应完整显示');
  const shortSwitch = await switcher.boundingBox();

  await switcher.click();
  await press(page.getByRole('option', { name: long.title, exact: true }));
  await button(long).waitFor();
  const longSize = await measure(button(long));
  assert.equal(longSize.width, shortSize.width, '标题位宽度不随标题长度改变');
  assert.equal(longSize.height, shortSize.height, '标题保持单行等高');
  assert.ok(longSize.contentWidth > longSize.width, '连续长名触发超宽布局');
  assert.equal(longSize.overflow, 'ellipsis');
  assert.equal(longSize.overflowX, 'hidden');
  assert.equal(longSize.whiteSpace, 'nowrap');
  assert.equal(await button(long).getAttribute('title'), long.title);
  assert.equal((await switcher.boundingBox()).x, shortSwitch.x, '切换箭头位置稳定');

  await row.getByRole('button', { name: '活动', exact: true }).click();
  assert.equal(await row.getByRole('button', { name: '活动', exact: true }).getAttribute('aria-current'), 'page');
  await button(long).click();
  const titleInput = row.getByRole('textbox', { name: '名称', exact: true });
  assert.equal(await titleInput.inputValue(), long.title);
  assert.equal(await titleInput.evaluate((element) => element.clientWidth), longSize.width);
  await titleInput.press('Escape');
  await button(long).waitFor();
});

test(acc.case('D-303', '同时打开几次工作流列表后，项目的工作流下拉里只有一个 Default，写着用于这个项目'), async () => {
  const name = accName('team');
  const fresh = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${fresh.id}`));
  const project = await api('POST', `/team/v1/spaces/${fresh.id}/projects`, { body: { title: accName('proj') } });
  await Promise.all(Array.from({ length: 5 }, () => api('GET', `/team/v1/spaces/${fresh.id}/workflows`)));
  await go(page, `#/team/${fresh.id}/projects/${project.id}`);
  await page.getByRole('heading', { level: 2, name: new RegExp(project.title) }).waitFor();
  await press(page.getByRole('button', { name: '任务', exact: true }));
  await press(page.getByRole('button', { name: '选择工作流', exact: true }));
  const defaults = page.getByRole('menuitem').filter({ hasText: '默认工作流' });
  await defaults.first().waitFor();
  assert.equal(await defaults.count(), 1, '工作流下拉里有不止一个 Default');
  assert.match(await defaults.innerText(), new RegExp(`用于：.*${project.title}`));
  await page.keyboard.press('Escape');
});

test(acc.case('D-326', '空项目的「待办」列写着「在这里新建第一条任务」，带「新建任务」按钮，其余列也是展开的'), async () => {
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await openProject(project);
  await page.getByRole('button', { name: '概览', exact: true }).and(page.locator('[aria-current=page]')).waitFor();
  await press(page.getByRole('button', { name: '任务', exact: true }));
  const todo = page.getByRole('region', { name: '待办', exact: true });
  await todo.getByText('在这里新建第一条任务', { exact: true }).waitFor();
  await page.getByRole('region', { name: '进行中', exact: true }).waitFor();
  await press(todo.getByRole('button', { name: '新建任务', exact: true }));
  const create = page.getByRole('dialog', { name: '新建任务' });
  await create.waitFor();
  await page.keyboard.press('Escape');
  await create.waitFor({ state: 'detached' });
});

test(acc.case('D-2351', '项目活动与概览的数字员工头像悬停可打开同一资料卡'),
  { skip: !WEEKLY && '每周档' }, async () => {
    const base = `/team/v1/spaces/${space.id}`;
    const { models } = await api('GET', `${base}/models?engine=codex`);
    assert.ok(models.some(({ id }) => id === TEAM_MODEL), `测试目录缺少 Codex 模型 ${TEAM_MODEL}`);
    const employee = await api('POST', `${base}/employees`, {
      body: { name: accName('emp'), engine: 'codex', model: TEAM_MODEL, access: 'space' },
    });
    employees.push(employee.username);
    const project = await api('POST', `${base}/projects`, { body: { title: accName('proj') } });
    const issue = await api('POST', `${base}/issues`, { body: {
      title: accName('issue'),
      project_id: project.id,
      assignee_type: 'employee',
      assignee_id: employee.id,
      description: 'Call beatrice_team issue_update on this assigned issue and set priority to high. Then stop.',
    } });
    cleanups.push(() => api('POST', `/team/v1/employees/${employee.id}/cancel-tasks`));
    const deadline = Date.now() + 240_000;
    let activity;
    while (Date.now() < deadline) {
      const { entries } = await api('GET', `/team/v1/projects/${project.id}/activity`);
      activity = entries.find((entry) => entry.actor_type === 'employee' && entry.actor_id === employee.id
        && entry.issue.id === issue.id && entry.action === 'priority_changed' && entry.details.to === 'high');
      if (activity) break;
      await page.waitForTimeout(2000);
    }
    assert.ok(activity, '数字员工没有生成这条优先级变更活动');

    const card = page.locator('[data-hover-card="employee"]');
    const row = (container) => container.locator(`[data-project-activity-id="${activity.id}"]`);
    const showCard = async (activityRow) => {
      await activityRow.locator('[data-avatar="employee"]').hover();
      await seen(card.getByText(employee.name, { exact: true }), '活动头像没有打开该员工的资料卡');
    };
    await openProject(project);
    await page.getByRole('button', { name: '概览', exact: true }).click();
    const assignee = page.getByRole('button').filter({ visible: true, has: page.getByText(employee.name, { exact: true }) }).filter({ hasText: '0/1' });
    await assignee.getByText(employee.name, { exact: true }).hover();
    await seen(card.getByText(employee.name, { exact: true }), '任务分布的员工名字没有打开资料卡');
    await assignee.click();
    await page.getByRole('button', { name: '清除分布筛选', exact: true }).waitFor();
    await page.getByRole('button', { name: '概览', exact: true }).click();
    await showCard(row(page.getByTestId('project-activity-summary').filter({ visible: true })));
    await page.getByRole('button', { name: '活动', exact: true }).click();
    await card.waitFor({ state: 'hidden' });

    const fullRow = row(page.getByTestId('project-activity'));
    await showCard(fullRow);
    await card.hover();
    await page.waitForTimeout(250);
    await seen(card, '移入资料卡后卡片提前关闭');
    await page.mouse.move(0, 0);
    await card.waitFor({ state: 'hidden' });
    await fullRow.getByRole('button', { name: `${issue.identifier} ${issue.title}`, exact: true }).click();
    await page.waitForURL(`**/#/team/${space.id}/issues/${issue.id}`);
    await openProject(project);
    await page.getByRole('button', { name: '活动', exact: true }).click();
    await showCard(fullRow);
    const detail = card.getByRole('button', { name: '详情 →', exact: true });
    await detail.hover();
    await detail.click();
    await page.waitForURL(`**/#/team/${space.id}/employees/${employee.id}`);
  });

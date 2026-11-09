// Team · 项目与资源：D-211 新建项目并挂 Git 资源；D-212 在 GitLab 上新建仓库、本机文件夹作第一次提交；D-213 挂 SSH 目录、名称下写主机:目录；
// D-299 项目详情顶栏面包屑「项目 › 项目名」、任务区是看板、列里新建归本项目；D-300 运行失败在项目层面露出；D-301 移除资源直接移除、弹提示；
// D-302 行菜单与 Solo 同说法、就地重命名；D-303 工作流下拉只有一个 Default（中文界面叫「默认工作流」）；
// D-304 拉取失败标在资源卡上、失败浮层写具体原因；D-305 属性栏收起给看板让宽度；D-306 没填名称的资源用仓库名当名称；
// D-325 看板空列默认展开、「显示」里可折叠成竖条；D-326 空项目「待办」列引导新建第一条任务；D-327 详情页头「置顶 + ⋮」菜单与列表行同一份；
// D-328 编辑资源只有 Git 仓库 / SVN 仓库 / SSH 目录三种、跨 AWB / SSH 换类型；D-329 项目行标「运行失败 N」、编辑资源把出问题的字段标红；
// D-338 新建项目时填好的资源不点「完成」也随「创建」提交，Git 地址格式不对时「创建」按不了；
// D-339 属性栏收起时「属性」上标红点，点「N 条任务运行失败」打开属性栏并定位到出错的资源卡；
// D-2264 挂 SVN 仓库：主机 + 地址，名称下写主机、悬停看类型和地址，改地址跟着变；
// D-2265 添加资源默认是共享文件夹，项目「文件」页上传文件夹、进目录、预览、删除后从「最近删除」找回。
// 团队空间、数字员工经控制面 /team/v1 对外接口准备，收尾整个删掉（项目、资源、上传的文件随之删除）。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { acc, accName, admin, after, app, before, CP_URL, deleteGitlabRepo, detach, gitlabFile, GITLAB_GROUP, gitlabToken, GITLAB_URL, go, PASSWORD, presetOpenDialog, press, seen, TEAM_MODEL, test, USER, WEEKLY } from './desktop.mjs';

let page;
let me;
let space;
const cleanups = [];
const weekly = { skip: !WEEKLY && '每周档' };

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
  try {
    if (page) await go(page, '#/cc-agent');
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾失败');
});

const dialog = (title) => page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: title, exact: true }) });

async function openProject(project) {
  await go(page, `#/team/${space.id}/projects/${project.id}`);
  await page.getByRole('heading', { level: 2, name: new RegExp(project.title) }).waitFor();
}

/** 资源区里的一条资源：按看得见的文字（名称、第二行），或名称悬停提示里的类型和完整地址找。 */
const resourceCard = (text) => {
  const rows = page.getByTestId('project-resource');
  return rows.filter({ hasText: text }).or(rows.filter({ has: page.locator(`[title*=${JSON.stringify(text)}]`) }));
};
/** 资源名称上的悬停提示（「类型 · 完整地址」） */
const resourceTip = async (card) => card.locator('[title]').first().getAttribute('title');

async function addResource(choice, fill) {
  await press(page.getByRole('button', { name: '添加资源' }).last());
  const d = dialog('添加资源');
  await d.waitFor();
  await press(d.getByRole('radio', { name: choice, exact: true }));
  await fill(d);
  await press(d.getByRole('button', { name: '保存', exact: true }));
  await d.waitFor({ state: 'detached' });
}

test(acc.case('D-211', '新建项目时挂 Git 仓库：进到项目详情，资源一行写仓库名，下面是分支，悬停名称看到「Git 仓库 · 地址 @ 分支」'), async () => {
  const title = accName('proj');
  await go(page, `#/team/${space.id}/projects`);
  await press(page.getByRole('button', { name: '新建项目' }).first());
  const create = dialog('新建项目');
  await create.waitFor();
  await create.getByLabel('名称', { exact: true }).fill(title);
  await create.getByLabel('描述', { exact: true }).fill('acc 项目目标');
  await press(create.getByRole('button', { name: '添加资源' }));
  const res = create.getByRole('group', { name: '添加资源' });
  await res.waitFor();
  await press(res.getByRole('radio', { name: 'Git 仓库', exact: true }));
  await res.getByLabel('Git 地址', { exact: true }).fill('https://gitlab.example.com/acc/app.git');
  await res.getByLabel('分支、tag 或 commit（可选）', { exact: true }).fill('main');
  await press(res.getByRole('button', { name: '完成', exact: true }));
  await res.waitFor({ state: 'detached' });
  await seen(create.getByTitle('Git 仓库 · https://gitlab.example.com/acc/app.git @ main'), '建项目弹窗里没列出待加的资源');
  await press(create.getByRole('button', { name: '创建', exact: true }));

  await page.waitForFunction((t) => /#\/team\/[^/]+\/projects\/tpj_/.test(location.hash) && document.body.innerText.includes(t), title);
  const card = resourceCard('https://gitlab.example.com/acc/app.git @ main');
  await card.waitFor();
  assert.deepEqual((await card.innerText()).split('\n').map((l) => l.trim()).filter(Boolean), ['app', 'main']);
  assert.equal(await resourceTip(card), 'Git 仓库 · https://gitlab.example.com/acc/app.git @ main');

  await go(page, `#/team/${space.id}/projects`);
  await page.getByRole('cell', { name: new RegExp(title) }).waitFor();
});

test(acc.case('D-212', '在 GitLab 上新建（在「Git 仓库」页签里切过去）：选本机文件夹作第一次提交，资源是 Git 仓库，GitLab 的 main 上有原文件'), async () => {
  // 空间连上公司 GitLab、新建仓库放验收组（经对外接口准备），收尾断开连接、删仓库
  const conn = await api('POST', `/team/v1/spaces/${space.id}/vcs/connections`, { body: { instance_url: GITLAB_URL, access_token: gitlabToken() } });
  cleanups.push(() => api('DELETE', `/team/v1/vcs/connections/${conn.id}`));
  await api('PATCH', `/team/v1/vcs/connections/${conn.id}`, { body: { repo_namespace: GITLAB_GROUP } });
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  const folderName = accName('folder');
  const local = path.join(mkdtempSync(path.join(tmpdir(), 'acc-')), folderName);
  mkdirSync(path.join(local, 'rtl'), { recursive: true });
  writeFileSync(path.join(local, 'rtl', 'top.v'), 'module top; endmodule\n');

  await openProject(project);
  await addResource('Git 仓库', async (d) => {
    await press(d.getByRole('button', { name: '还没有仓库？在 GitLab 上新建', exact: true }));
    presetOpenDialog([local]);
    await press(d.getByRole('button', { name: '选择文件夹…', exact: true }));
    await d.getByText(folderName, { exact: true }).waitFor({ timeout: 60_000 });
    // 仓库名默认填文件夹名
    assert.equal(await d.getByLabel('仓库名（可选）', { exact: true }).inputValue(), folderName);
  });
  const [res] = await api('GET', `/team/v1/projects/${project.id}/resources`);
  cleanups.push(() => deleteGitlabRepo(res.ref.git_url));
  assert.equal(res.ref.source, 'git');
  assert.equal(res.ref.git_url, `${GITLAB_URL}/${GITLAB_GROUP}/${folderName}.git`);
  const card = resourceCard(folderName);
  await card.waitFor();
  assert.match(await resourceTip(card), /^Git 仓库 · /);
  assert.equal(await gitlabFile(res.ref.git_url, 'main', 'rtl/top.v'), 'module top; endmodule\n');
});

test(acc.case('D-213', '挂 SSH 目录：名称下面写「主机:目录」，悬停名称看到「SSH 目录 · 主机:目录」，改目录后跟着变'), async () => {
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await openProject(project);
  await addResource('SSH 目录', async (d) => {
    await d.getByLabel('SSH 主机', { exact: true }).fill('acc-host');
    await d.getByLabel('目录', { exact: true }).fill('/data/acc-proj');
    await d.getByText('活必须在这台机器上干时才用', { exact: false }).waitFor();
  });
  const card = resourceCard('acc-host:/data/acc-proj');
  await card.waitFor();
  assert.deepEqual((await card.innerText()).split('\n').map((l) => l.trim()).filter(Boolean), ['acc-proj', 'acc-host:/data/acc-proj']);
  assert.equal(await resourceTip(card), 'SSH 目录 · acc-host:/data/acc-proj');

  await press(card.getByRole('button', { name: '编辑资源' }));
  const d = dialog('编辑资源');
  await d.waitFor();
  await d.getByLabel('目录', { exact: true }).fill('/data/acc-other');
  await press(d.getByRole('button', { name: '保存', exact: true }));
  await resourceCard('acc-host:/data/acc-other').waitFor();
  const [res] = await api('GET', `/team/v1/projects/${project.id}/resources`);
  assert.equal(res.ref.dir, '/data/acc-other');
});

test(acc.case('D-2264', '挂 SVN 仓库：主机 + 地址，名称下面写主机，悬停名称看到「SVN 仓库 · 主机 · 地址」，对话框说明每人一份工作副本，改地址跟着变'), async () => {
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  const url = 'svn://svn.example.com/acc/usb_phy/trunk';
  await openProject(project);
  await addResource('SVN 仓库', async (d) => {
    await d.getByText('每名员工用自己在这台主机上的账号', { exact: false }).waitFor();
    assert.equal(await d.getByLabel('目录', { exact: true }).count(), 0, 'SVN 仓库不该有「目录」');
    await d.getByLabel('SSH 主机', { exact: true }).fill('acc-host');
    await d.getByLabel('SVN 地址', { exact: true }).fill(url);
    assert.match(await d.getByTestId('resource-mode-hint').innerText(), /工作副本/);
  });
  const card = resourceCard(`acc-host · ${url}`);
  await card.waitFor();
  assert.deepEqual((await card.innerText()).split('\n').map((l) => l.trim()).filter(Boolean), ['usb_phy', 'acc-host']);
  assert.equal(await resourceTip(card), `SVN 仓库 · acc-host · ${url}`);

  await press(card.getByRole('button', { name: '编辑资源' }));
  const d = dialog('编辑资源');
  await d.waitFor();
  const branch = 'svn://svn.example.com/acc/usb_phy/branches/b1';
  await d.getByLabel('SVN 地址', { exact: true }).fill(branch);
  await press(d.getByRole('button', { name: '保存', exact: true }));
  await resourceCard(`acc-host · ${branch}`).waitFor();
  const [res] = await api('GET', `/team/v1/projects/${project.id}/resources`);
  assert.deepEqual([res.kind, res.ref.url], ['svn', branch]);
});

async function until(pred, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await pred();
    if (v) return v;
    await page.waitForTimeout(500);
  }
  assert.fail(label);
}

test(acc.case('D-299', '项目详情顶栏面包屑「项目 › 项目名」，任务区默认看板，「待办」列里新建的任务属于这个项目'), async () => {
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), status: 'todo', project_id: project.id } });
  await openProject(project);
  const crumb = page.getByRole('heading', { level: 1 });
  await crumb.getByRole('button', { name: '项目', exact: true }).waitFor();
  await seen(crumb.getByText(project.title, { exact: true }), '顶栏面包屑里没有项目名');
  const todo = page.getByRole('region', { name: '待办', exact: true });
  await todo.locator(`[data-issue-id="${issue.id}"]`).waitFor();

  const title = accName('issue');
  await press(todo.getByRole('button', { name: '在「待办」里新建任务', exact: true }));
  const create = page.getByRole('dialog', { name: '新建任务' });
  await create.getByLabel('标题', { exact: true }).fill(title);
  await press(create.getByRole('button', { name: '创建任务', exact: true }));
  const created = await until(async () => {
    const r = await api('GET', `/team/v1/spaces/${space.id}/issues?project=${project.id}`);
    return r.issues.find((i) => i.title === title);
  }, '在项目里新建的任务没有归到这个项目');
  await todo.locator(`[data-issue-id="${created.id}"]`).waitFor();
});

test(acc.case('D-300', '任务运行失败后，项目详情进度下写「1 条任务运行失败」，点开能进到那条任务'), weekly, async () => {
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', instructions: '只回复 OK，不做别的。' },
  });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await api('POST', `/team/v1/projects/${project.id}/resources`, {
    body: { kind: 'awb', ref: { source: 'git', git_url: 'https://acc-unreachable.invalid/acc/broken.git' } },
  });
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    body: { title: accName('issue'), status: 'todo', project_id: project.id, assignee_type: 'employee', assignee_id: emp.id },
  });
  const run = await until(async () => {
    const [latest] = [...(await api('GET', `/team/v1/issues/${issue.id}/runs`))].sort((a, b) => b.created_at.localeCompare(a.created_at));
    return latest && ['completed', 'failed', 'cancelled'].includes(latest.status) && latest;
  }, '运行没有结束', 300_000);
  assert.equal(run.status, 'failed', `仓库拉不下来，运行却是 ${run.status}`);

  await openProject(project);
  const failed = page.getByTestId('project-failed-runs');
  assert.equal((await failed.innerText()).trim(), '1 条任务运行失败');
  await press(failed);
  const row = page.getByRole('dialog').getByRole('button', { name: new RegExp(issue.identifier) });
  assert.match(await row.innerText(), new RegExp(`${emp.name} · `));
  await press(row);
  await page.waitForFunction((id) => location.hash.endsWith(`/issues/${id}`), issue.id);
});

test(acc.case('D-301', '移除资源不再确认：点「移除资源」→ 资源当场消失、弹「已移除资源」，不出确认框'), async () => {
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await api('POST', `/team/v1/projects/${project.id}/resources`, {
    body: { kind: 'awb', ref: { source: 'git', git_url: 'https://gitlab.example.com/acc/keep.git' } },
  });
  await openProject(project);
  const card = resourceCard('https://gitlab.example.com/acc/keep.git');
  await press(card.getByRole('button', { name: '移除资源', exact: true }));
  await card.waitFor({ state: 'detached' });
  assert.equal(await page.getByRole('alertdialog').count(), 0, '移除资源不该再弹确认框');
  await page.getByText('已移除资源', { exact: true }).first().waitFor();
  assert.equal((await api('GET', `/team/v1/projects/${project.id}/resources`)).length, 0, '服务端资源还在');
});

test(acc.case('D-302', '项目行菜单是「重命名项目 / 置顶项目 / 删除项目」，重命名就地改名'), async () => {
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await go(page, `#/team/${space.id}/projects`);
  const row = page.getByRole('row').filter({ hasText: project.title });
  await press(row.getByRole('button', { name: '项目操作', exact: true }));
  const items = await page.getByRole('menuitem').allInnerTexts();
  assert.deepEqual(items.map((x) => x.trim()), ['重命名项目', '置顶项目', '删除项目']);
  await press(page.getByRole('menuitem', { name: '重命名项目', exact: true }));
  const renamed = accName('proj');
  const input = page.getByRole('main').getByRole('textbox', { name: '名称', exact: true });
  await input.fill(renamed);
  await input.press('Enter');
  await page.getByRole('cell', { name: new RegExp(renamed) }).waitFor();
  assert.equal((await api('GET', `/team/v1/projects/${project.id}`)).title, renamed);
  await openProject({ ...project, title: renamed });
});

test(acc.case('D-303', '同时打开几次工作流列表后，项目的工作流下拉里只有一个 Default，写着用于这个项目'), async () => {
  const name = accName('team');
  const fresh = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${fresh.id}`));
  const project = await api('POST', `/team/v1/spaces/${fresh.id}/projects`, { body: { title: accName('proj') } });
  await Promise.all(Array.from({ length: 5 }, () => api('GET', `/team/v1/spaces/${fresh.id}/workflows`)));
  await go(page, `#/team/${fresh.id}/projects/${project.id}`);
  await page.getByRole('heading', { level: 2, name: new RegExp(project.title) }).waitFor();
  await press(page.getByRole('button', { name: '选择工作流', exact: true }));
  const defaults = page.getByRole('menuitem').filter({ hasText: '默认工作流' });
  await defaults.first().waitFor();
  assert.equal(await defaults.count(), 1, '工作流下拉里有不止一个 Default');
  assert.match(await defaults.innerText(), new RegExp(`用于：.*${project.title}`));
  await page.keyboard.press('Escape');
});

test(acc.case('D-304', '资源拉不下来：资源卡标红写「最近一次拉取失败：地址无法解析」，失败浮层写同一个具体原因'), weekly, async () => {
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', instructions: '只回复 OK，不做别的。' },
  });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await api('POST', `/team/v1/projects/${project.id}/resources`, {
    body: { kind: 'awb', ref: { source: 'git', git_url: 'https://acc-unreachable.invalid/acc/broken.git' } },
  });
  await api('POST', `/team/v1/projects/${project.id}/resources`, {
    body: { kind: 'ssh', ref: { host_id: 'acc-host', dir: '/data/acc-fine' } },
  });
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    body: { title: accName('issue'), status: 'todo', project_id: project.id, assignee_type: 'employee', assignee_id: emp.id },
  });
  const run = await until(async () => {
    const [latest] = [...(await api('GET', `/team/v1/issues/${issue.id}/runs`))].sort((a, b) => b.created_at.localeCompare(a.created_at));
    return latest && ['completed', 'failed', 'cancelled'].includes(latest.status) && latest;
  }, '运行没有结束', 300_000);
  assert.equal(run.status, 'failed', `仓库拉不下来，运行却是 ${run.status}`);

  await openProject(project);
  const reason = '地址无法解析（acc-unreachable.invalid）';
  const broken = resourceCard('broken');
  await broken.getByTestId('resource-failure').getByText(`最近一次拉取失败：${reason}`, { exact: true }).waitFor();
  assert.equal(await resourceCard('/data/acc-fine').getByTestId('resource-failure').count(), 0, '没坏的 SSH 资源也被标了拉取失败');
  await press(broken.getByTestId('resource-failure').getByRole('button', { name: '编辑', exact: true }));
  await dialog('编辑资源').waitFor();
  await page.keyboard.press('Escape');

  await press(page.getByTestId('project-failed-runs'));
  const row = page.getByRole('dialog').getByRole('button', { name: new RegExp(issue.identifier) });
  assert.match(await row.innerText(), new RegExp(reason.replace(/[()（）]/g, '.')));
  await page.keyboard.press('Escape');
});

test(acc.case('D-305', '项目详情点「属性」→ 右栏收起、标题下留进度；重新打开还是收起；再点「属性」恢复'), async () => {
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await api('POST', `/team/v1/projects/${project.id}/resources`, {
    body: { kind: 'awb', ref: { source: 'git', git_url: 'https://gitlab.example.com/acc/fold.git' } },
  });
  await openProject(project);
  const card = resourceCard('fold.git');
  await card.waitFor();
  const props = page.getByRole('button', { name: '属性', exact: true });
  try {
    await press(props);
    await card.waitFor({ state: 'detached' });
    assert.match(await page.getByTestId('project-summary').innerText(), /0\/0/);

    await openProject(project);
    await page.getByTestId('project-summary').waitFor();
    assert.equal(await card.count(), 0, '重新打开项目后属性栏又展开了');
  } finally {
    if ((await props.getAttribute('aria-pressed')) === 'false') await press(props);
  }
  await card.waitFor();
  assert.equal(await page.getByTestId('project-summary').count(), 0);
});

test(acc.case('D-306', '没填名称的 Git 资源：名称是仓库名，下面写「默认分支」，悬停名称看到「Git 仓库 · 完整地址」、不带 AWB'), async () => {
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  const url = 'https://gitlab.example.com/acc-group/very-long-subgroup-name/acc-ux-trial.git';
  await api('POST', `/team/v1/projects/${project.id}/resources`, { body: { kind: 'awb', ref: { source: 'git', git_url: url } } });
  await openProject(project);
  const card = resourceCard('acc-ux-trial');
  await card.waitFor();
  assert.deepEqual((await card.innerText()).split('\n').map((l) => l.trim()).filter(Boolean), ['acc-ux-trial', '默认分支']);
  assert.equal(await resourceTip(card), `Git 仓库 · ${url}`);
});

test(acc.case('D-325', '项目详情看板的空列默认都展开；「显示」里打开「折叠空列」后空列收成竖条，点竖条展开，重新打开项目还是折叠'), async () => {
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), status: 'todo', project_id: project.id } });
  await openProject(project);
  const todo = page.getByRole('region', { name: '待办', exact: true });
  await todo.locator(`[data-issue-id="${issue.id}"]`).waitFor();
  const inProgress = page.getByRole('region', { name: '进行中', exact: true });
  await inProgress.waitFor();
  await page.getByRole('region', { name: '待验收', exact: true }).waitFor();
  assert.equal(await page.locator('[data-collapsed]').count(), 0, '空列默认就折叠成了竖条');

  await press(page.getByRole('button', { name: '显示', exact: true }));
  await page.getByRole('switch', { name: '折叠空列', exact: true }).check();
  await page.keyboard.press('Escape');
  const strip = page.getByRole('button', { name: '展开「进行中」列（没有任务）', exact: true });
  await strip.waitFor();
  assert.ok((await strip.boundingBox()).width <= 48, '空列没有收成竖条');
  assert.match(await strip.innerText(), /进行中[\s\S]*0/);
  assert.equal(await inProgress.count(), 0);
  await press(strip);
  await inProgress.waitFor();

  await openProject(project);
  await todo.locator(`[data-issue-id="${issue.id}"]`).waitFor();
  await page.getByRole('button', { name: '展开「待验收」列（没有任务）', exact: true }).waitFor();
});

test(acc.case('D-326', '空项目的「待办」列写着「在这里新建第一条任务」，带「新建任务」按钮，其余列也是展开的'), async () => {
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await openProject(project);
  const todo = page.getByRole('region', { name: '待办', exact: true });
  await todo.getByText('在这里新建第一条任务', { exact: true }).waitFor();
  await page.getByRole('region', { name: '进行中', exact: true }).waitFor();
  await press(todo.getByRole('button', { name: '新建任务', exact: true }));
  const create = page.getByRole('dialog', { name: '新建任务' });
  await create.waitFor();
  await page.keyboard.press('Escape');
  await create.waitFor({ state: 'detached' });
});

test(acc.case('D-327', '项目详情页头是「置顶」和「⋮」，⋮ 菜单和列表行一样；「重命名项目」就地改标题'), async () => {
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await openProject(project);
  assert.equal(await page.getByRole('button', { name: '删除项目', exact: true }).count(), 0, '页头还有单独的删除按钮');
  await page.getByRole('button', { name: '置顶项目', exact: true }).waitFor();
  await press(page.getByRole('button', { name: '项目操作', exact: true }));
  const items = page.getByRole('menuitem');
  await items.first().waitFor();
  assert.deepEqual((await items.allInnerTexts()).map((t) => t.trim()), ['重命名项目', '置顶项目', '删除项目']);
  await press(page.getByRole('menuitem', { name: '重命名项目', exact: true }));
  const title = accName('proj');
  const input = page.getByLabel('名称', { exact: true });
  await input.fill(title);
  await input.press('Enter');
  await page.getByRole('heading', { name: title, exact: true }).waitFor();
  await until(async () => (await api('GET', `/team/v1/projects/${project.id}`)).title === title, '改名没存到服务端');
});

test(acc.case('D-328', '编辑资源只有 Git 仓库 / SVN 仓库 / SSH 目录；SSH 资源换成 Git 仓库保存后，原来的 SSH 资源被替换'), async () => {
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await api('POST', `/team/v1/projects/${project.id}/resources`, { body: { kind: 'ssh', ref: { host_id: 'acc-host', dir: '/data/acc-swap' } } });
  await openProject(project);
  const card = resourceCard('acc-host:/data/acc-swap');
  await press(card.getByRole('button', { name: '编辑资源' }));
  const d = dialog('编辑资源');
  await d.waitFor();
  assert.deepEqual((await d.getByRole('radio').allInnerTexts()).map((t) => t.trim()), ['Git 仓库', 'SVN 仓库', 'SSH 目录']);
  await press(d.getByRole('radio', { name: 'Git 仓库', exact: true }));
  await d.getByText('换成这种类型后，保存会用新资源替换原来的资源。', { exact: true }).waitFor();
  await d.getByLabel('Git 地址', { exact: true }).fill('https://gitlab.example.com/acc/swap.git');
  await press(d.getByRole('button', { name: '保存', exact: true }));
  await d.waitFor({ state: 'detached' });
  const git = resourceCard('https://gitlab.example.com/acc/swap.git');
  await git.waitFor();
  await card.waitFor({ state: 'detached' });
  const list = await api('GET', `/team/v1/projects/${project.id}/resources`);
  assert.deepEqual(list.map((r) => r.kind), ['awb']);
});

test(acc.case('D-329', '运行失败后项目行标红色「运行失败 1」；编辑那条资源时「Git 地址」标红写原因，改了就不标'), weekly, async () => {
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', instructions: '只回复 OK，不做别的。' },
  });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  const fine = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await api('POST', `/team/v1/projects/${project.id}/resources`, {
    body: { kind: 'awb', ref: { source: 'git', git_url: 'https://acc-unreachable.invalid/acc/broken.git' } },
  });
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    body: { title: accName('issue'), status: 'todo', project_id: project.id, assignee_type: 'employee', assignee_id: emp.id },
  });
  const run = await until(async () => {
    const [latest] = [...(await api('GET', `/team/v1/issues/${issue.id}/runs`))].sort((a, b) => b.created_at.localeCompare(a.created_at));
    return latest && ['completed', 'failed', 'cancelled'].includes(latest.status) && latest;
  }, '运行没有结束', 300_000);
  assert.equal(run.status, 'failed', `仓库拉不下来，运行却是 ${run.status}`);

  await go(page, `#/team/${space.id}/projects`);
  const row = page.getByRole('row').filter({ hasText: project.title });
  await row.getByTestId('project-row-failed').getByText('运行失败 1', { exact: true }).waitFor();
  await page.getByRole('row').filter({ hasText: fine.title }).waitFor();
  assert.equal(await page.getByRole('row').filter({ hasText: fine.title }).getByTestId('project-row-failed').count(), 0, '没失败的项目也标了运行失败');

  await openProject(project);
  const card = resourceCard('broken');
  await press(card.getByTestId('resource-failure').getByRole('button', { name: '编辑', exact: true }));
  const d = dialog('编辑资源');
  await d.waitFor();
  const url = d.getByLabel('Git 地址', { exact: true });
  assert.equal(await url.getAttribute('aria-invalid'), 'true', '「Git 地址」没有标红');
  const reason = d.getByText('最近一次拉取失败：地址无法解析（acc-unreachable.invalid）', { exact: true });
  await reason.waitFor();
  await url.fill('https://gitlab.example.com/acc/fixed.git');
  await reason.waitFor({ state: 'detached' });
  assert.equal(await url.getAttribute('aria-invalid'), null);
  await page.keyboard.press('Escape');
  await d.waitFor({ state: 'detached' });
});

test(acc.case('D-338', '新建项目：Git 地址格式不对时标红、「创建」按不了；填对后不点「完成」直接创建，资源也带上'), async () => {
  const title = accName('proj');
  const url = 'https://gitlab.example.com/acc/pending.git';
  await go(page, `#/team/${space.id}/projects`);
  await press(page.getByRole('button', { name: '新建项目' }).first());
  const create = dialog('新建项目');
  await create.waitFor();
  await create.getByLabel('名称', { exact: true }).fill(title);
  await press(create.getByRole('button', { name: '添加资源' }));
  const res = create.getByRole('group', { name: '添加资源' });
  await press(res.getByRole('radio', { name: 'Git 仓库', exact: true }));
  const field = res.getByLabel('Git 地址', { exact: true });
  const createButton = create.getByRole('button', { name: '创建', exact: true });

  await field.fill('gitlab.example.com/acc/app');
  await res.getByText(/^Git 地址格式不对/).waitFor();
  assert.equal(await field.getAttribute('aria-invalid'), 'true', '格式不对的地址没有标红');
  assert.ok(await createButton.isDisabled(), '地址格式不对，「创建」还能点');

  await field.fill(url);
  await res.getByText(/^Git 地址格式不对/).waitFor({ state: 'detached' });
  await press(createButton);

  await page.waitForFunction((t) => /#\/team\/[^/]+\/projects\/tpj_/.test(location.hash) && document.body.innerText.includes(t), title);
  await resourceCard(url).waitFor();
});

test(acc.case('D-339', '属性栏收起时「属性」上有红点；点「1 条任务运行失败」→ 属性栏打开，出错的资源卡在眼前'), weekly, async () => {
  const emp = await api('POST', `/team/v1/spaces/${space.id}/employees`, {
    body: { name: accName('emp'), engine: 'claude', model: TEAM_MODEL, access: 'space', instructions: '只回复 OK，不做别的。' },
  });
  cleanups.push(async () => {
    await admin('admin_operator_node_data_cleanup', { name: emp.username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
    await admin('admin_operator_delete', { name: emp.username });
  });
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await api('POST', `/team/v1/projects/${project.id}/resources`, {
    body: { kind: 'awb', ref: { source: 'git', git_url: 'https://acc-unreachable.invalid/acc/broken.git' } },
  });
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, {
    body: { title: accName('issue'), status: 'todo', project_id: project.id, assignee_type: 'employee', assignee_id: emp.id },
  });
  const run = await until(async () => {
    const [latest] = [...(await api('GET', `/team/v1/issues/${issue.id}/runs`))].sort((a, b) => b.created_at.localeCompare(a.created_at));
    return latest && ['completed', 'failed', 'cancelled'].includes(latest.status) && latest;
  }, '运行没有结束', 300_000);
  assert.equal(run.status, 'failed', `仓库拉不下来，运行却是 ${run.status}`);

  await openProject(project);
  const props = page.getByRole('button', { name: '属性', exact: true });
  const badge = props.getByTestId('aside-badge');
  try {
    if ((await props.getAttribute('aria-pressed')) === 'true') await press(props);
    await badge.waitFor();
    await press(page.getByTestId('project-summary').getByTestId('project-failed-runs'));
    const failure = resourceCard('broken').getByTestId('resource-failure');
    await failure.getByText(/^最近一次拉取失败：/).waitFor();
    await failure.getByRole('button', { name: '编辑', exact: true }).waitFor();
    assert.ok(await failure.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= window.innerHeight;
    }), '出错的资源卡不在可视区里');
    assert.equal(await badge.count(), 0, '属性栏打开了，红点还在');
  } finally {
    if ((await props.getAttribute('aria-pressed')) === 'false') await press(props);
  }
});

test(acc.case('D-1546', '添加资源：地址框里按回车就保存；浏览器地址栏的 /tree/分支 链接敲完离开输入框才拆成地址和 ref'), async () => {
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await openProject(project);
  await press(page.getByRole('button', { name: '添加资源' }).last());
  const d = dialog('添加资源');
  await d.waitFor();
  await press(d.getByRole('radio', { name: 'Git 仓库', exact: true }));
  const url = d.getByLabel('Git 地址', { exact: true });
  const ref = d.getByLabel('分支、tag 或 commit（可选）', { exact: true });

  const full = 'https://gitlab.example.com/acc/group/app/-/tree/release/2026-09?ref_type=heads';
  await url.fill(full);
  assert.equal(await url.inputValue(), full, '敲的过程中就被拆了');
  assert.equal(await ref.inputValue(), '', '敲的过程中 ref 就被填了');
  await ref.focus(); // 离开地址框
  assert.equal(await url.inputValue(), 'https://gitlab.example.com/acc/group/app', '链接里的 /-/tree/ 没拆掉');
  assert.equal(await ref.inputValue(), 'release/2026-09', 'ref 没带过来');
  await url.press('Enter');
  await d.waitFor({ state: 'detached' });
  await resourceCard('https://gitlab.example.com/acc/group/app @ release/2026-09').waitFor();
  const [res] = await api('GET', `/team/v1/projects/${project.id}/resources`);
  assert.equal(res.ref.git_url, 'https://gitlab.example.com/acc/group/app');
  assert.equal(res.ref.ref, 'release/2026-09');

  // 没填地址时回车不提交
  await press(page.getByRole('button', { name: '添加资源' }).last());
  const again = dialog('添加资源');
  await again.waitFor();
  await press(again.getByRole('radio', { name: 'Git 仓库', exact: true }));
  await again.getByLabel('Git 地址', { exact: true }).press('Enter');
  await again.waitFor();
  assert.equal((await api('GET', `/team/v1/projects/${project.id}/resources`)).length, 1);
  await page.keyboard.press('Escape');
});

test(acc.case('D-2265', '共享文件夹：添加资源默认就是它、不用填直接保存；项目「文件」页上传文件夹、进目录、点文件预览，删除后从「最近删除」找回'), async () => {
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  const folderName = accName('folder');
  const local = path.join(mkdtempSync(path.join(tmpdir(), 'acc-')), folderName);
  mkdirSync(path.join(local, 'docs'), { recursive: true });
  writeFileSync(path.join(local, 'docs', 'plan.md'), '# acc 计划\n\n第一步\n');
  writeFileSync(path.join(local, 'notes.txt'), 'acc notes\n');

  await openProject(project);
  await press(page.getByRole('button', { name: '添加资源' }).last());
  const d = dialog('添加资源');
  await d.waitFor();
  assert.equal(await d.getByRole('radio', { name: '共享文件夹', exact: true }).getAttribute('aria-checked'), 'true', '添加资源没默认停在共享文件夹');
  await press(d.getByRole('button', { name: '保存', exact: true }));
  await d.waitFor({ state: 'detached' });
  const card = resourceCard('共享文件夹');
  await card.waitFor();
  assert.deepEqual((await card.innerText()).split('\n').map((l) => l.trim()).filter(Boolean), ['共享文件夹'], '共享文件夹下面不该有第二行');

  await press(card.getByRole('button', { name: '浏览文件' }));
  await page.waitForFunction(() => /\/projects\/[^/]+\/files/.test(location.hash));
  await page.getByText('还没有文件。', { exact: false }).waitFor();
  presetOpenDialog([local]);
  await press(page.getByRole('button', { name: '上传', exact: true }));
  await press(page.getByRole('menuitem', { name: '上传文件夹' }));
  const list = page.getByTestId('project-files');
  await list.getByRole('button', { name: folderName, exact: true }).waitFor({ timeout: 60_000 });
  await press(list.getByRole('button', { name: folderName, exact: true }));
  await list.getByRole('button', { name: 'docs', exact: true }).waitFor();
  await press(list.getByRole('button', { name: 'docs', exact: true }));
  await press(list.getByRole('button', { name: 'plan.md', exact: true }));
  await seen(page.getByText('第一步'), '点 plan.md 没预览出内容');
  await page.keyboard.press('Escape');

  const [res] = await api('GET', `/team/v1/projects/${project.id}/resources`);
  const row = list.getByTestId('project-file').filter({ hasText: 'plan.md' });
  await press(row.getByRole('button', { name: 'plan.md 的操作' }));
  await press(page.getByRole('menuitem', { name: '删除', exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }));
  await row.waitFor({ state: 'detached' });
  await press(page.getByRole('button', { name: '最近删除', exact: true }));
  const versions = page.getByTestId('file-versions');
  await versions.getByText(`${folderName}/docs/plan.md`, { exact: true }).waitFor();
  await press(versions.getByRole('button', { name: '恢复', exact: true }));
  await list.getByRole('button', { name: 'plan.md', exact: true }).waitFor();
  const back = await api('GET', `/team/v1/project-resources/${res.id}/files?path=${encodeURIComponent(`${folderName}/docs`)}`);
  assert.deepEqual(back.entries.map((e) => e.name), ['plan.md']);
});


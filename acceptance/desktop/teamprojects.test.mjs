// Team · 项目与资源：D-211 新建项目并挂 Git 资源；D-212 本机文件夹上传成 AWB 资源；D-213 挂 SSH 资源、显示原地模式。
// 团队空间经控制面 /team/v1 对外接口准备，收尾整个删掉（项目、资源、上传的文件随之删除）。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, presetOpenDialog, press, test, USER } from './desktop.mjs';

let page;
let me;
let space;
const cleanups = [];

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
  await page.getByRole('heading', { name: new RegExp(project.title) }).waitFor();
}

/** 资源区里一条资源的卡片（按文案找）。 */
const resourceCard = (text) => page.getByTestId('project-resource').filter({ hasText: text });

async function addResource(choice, fill) {
  await press(page.getByRole('button', { name: '添加资源' }).last());
  const d = dialog('添加资源');
  await d.waitFor();
  await press(d.getByRole('radio', { name: choice, exact: true }));
  await fill(d);
  await press(d.getByRole('button', { name: '保存', exact: true }));
  await d.waitFor({ state: 'detached' });
}

test(acc.case('D-211', '新建项目时挂 Git 仓库：进到项目详情，资源显示地址、ref 和「并行」'), async () => {
  const title = accName('proj');
  await go(page, `#/team/${space.id}/projects`);
  await press(page.getByRole('button', { name: '新建项目' }).first());
  const create = dialog('新建项目');
  await create.waitFor();
  await create.getByLabel('名称', { exact: true }).fill(title);
  await create.getByLabel('描述', { exact: true }).fill('acc 项目目标');
  await press(create.getByRole('button', { name: '添加资源' }));
  const res = dialog('添加资源');
  await res.waitFor();
  await res.getByLabel('Git 地址', { exact: true }).fill('https://gitlab.example.com/acc/app.git');
  await res.getByLabel('分支、tag 或 commit（可选）', { exact: true }).fill('main');
  await press(res.getByRole('button', { name: '保存', exact: true }));
  await res.waitFor({ state: 'detached' });
  assert.ok(await create.getByText('https://gitlab.example.com/acc/app.git @ main').isVisible(), '建项目弹窗里没列出待加的资源');
  await press(create.getByRole('button', { name: '创建', exact: true }));

  await page.waitForFunction((t) => /#\/team\/[^/]+\/projects\/tpj_/.test(location.hash) && document.body.innerText.includes(t), title);
  const card = resourceCard('https://gitlab.example.com/acc/app.git @ main');
  await card.waitFor();
  assert.match(await card.innerText(), /AWB · Git/);
  assert.equal((await card.getByTestId('resource-mode').innerText()).trim(), '并行');

  await go(page, `#/team/${space.id}/projects`);
  await page.getByRole('cell', { name: new RegExp(title) }).waitFor();
});

test(acc.case('D-212', '从本机文件夹上传：资源显示文件夹名和「原地」，Server 上的 zip 里有原文件'), async () => {
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  const folderName = accName('folder');
  const local = path.join(mkdtempSync(path.join(tmpdir(), 'acc-')), folderName);
  mkdirSync(path.join(local, 'rtl'), { recursive: true });
  writeFileSync(path.join(local, 'rtl', 'top.v'), 'module top; endmodule\n');

  await openProject(project);
  await addResource('本机文件夹', async (d) => {
    presetOpenDialog([local]);
    await press(d.getByRole('button', { name: '选择文件夹…', exact: true }));
    await d.getByText(folderName, { exact: true }).waitFor({ timeout: 60_000 });
  });
  const card = resourceCard(folderName);
  await card.waitFor();
  assert.match(await card.innerText(), /AWB · 上传/);
  assert.equal((await card.getByTestId('resource-mode').innerText()).trim(), '原地');

  const [res] = await api('GET', `/team/v1/projects/${project.id}/resources`);
  assert.equal(res.ref.source, 'upload');
  const zip = Buffer.from(await (await fetch(`${CP_URL}/team/v1/blobs/${res.ref.blob_id}`, {
    headers: { Authorization: `Bearer ${me.token}` },
  })).arrayBuffer());
  assert.equal(zip.subarray(0, 2).toString(), 'PK', '上传的不是 zip');
  assert.ok(zip.includes(Buffer.from('rtl/top.v')), 'zip 里没有原文件 rtl/top.v');
});

test(acc.case('D-213', '挂 SSH 资源：显示「主机:目录」和「原地」，改目录后跟着变'), async () => {
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj') } });
  await openProject(project);
  await addResource('SSH 项目', async (d) => {
    await d.getByText('主机按数字员工分别登记，到数字员工配置页登记 SSH 主机。').waitFor();
    await d.getByLabel('SSH 主机', { exact: true }).fill('acc-host');
    await d.getByLabel('目录', { exact: true }).fill('/data/acc-proj');
  });
  const card = resourceCard('acc-host:/data/acc-proj');
  await card.waitFor();
  assert.match(await card.innerText(), /SSH/);
  assert.equal((await card.getByTestId('resource-mode').innerText()).trim(), '原地');

  await press(card.getByRole('button', { name: '编辑资源' }));
  const d = dialog('编辑资源');
  await d.waitFor();
  await d.getByLabel('目录', { exact: true }).fill('/data/acc-other');
  await press(d.getByRole('button', { name: '保存', exact: true }));
  await resourceCard('acc-host:/data/acc-other').waitFor();
  const [res] = await api('GET', `/team/v1/projects/${project.id}/resources`);
  assert.equal(res.ref.dir, '/data/acc-other');
});

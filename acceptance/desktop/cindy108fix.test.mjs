// 上游 v0.1.108 第二批的本仓修复：D-81 计划卡编辑后批准不弹「保存失败」[A/S]、D-82 文件夹标签下载成 zip [A/S]、
// D-83 自动化任务不选模型用 Server 默认模型 [双][A]、D-84 前置检查语法错误存不进去 [A]、
// D-85 agent 回复中开启目标不被这一轮结束误暂停 [双][A]。
// 结果核对：文件经 Server 对外接口读，模型目录经 agent_capabilities 读，其余看界面。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  SSH_BASE, SSH_HOST, acc, accName, after, app, automationCell, before, chooseEngine, chooseModel, choosePermission,
  closeMenus, currentEngine, deleteAutomation, deleteSession, detach, ensureFixtureProject, ensureFixtureSshProject,
  go, node, openNewDraftForProject, presetSaveDialog, press, sendChatMessage, sessionRow, test, waitSessionIdle,
  withSshUploadEnabled,
} from './desktop.mjs';

/** 两个引擎的模型目录里都有、出字快的模型。 */
const FAST_MODEL = 'glm-5.3-flash';
let page;
let n;
let WS;
let originalEngine;
const sessions = [];
const automations = [];
/** 收尾要删的东西：AWB 工作区相对路径、SSH 远端绝对路径（文件在前、目录在后）。 */
const awbPaths = [];
const sshPaths = [];

before(async () => {
  ({ page } = await app());
  n = await node();
  WS = await ensureFixtureProject(page);
  await openNewDraftForProject(page, WS);
  originalEngine = await currentEngine(page);
});

after(async () => {
  try {
    for (const name of automations) await deleteAutomation(page, name);
    for (const id of sessions) await deleteSession(page, id).catch(() => {});
    // 用例中途失败时有的文件根本没写出来，不存在的跳过；其它删除失败收尾判红。
    const failures = [];
    const check = (p, r) => {
      if (r.status === 200 && !r.body.error) return;
      const msg = JSON.stringify(r.body).slice(0, 200);
      if (!/not.?found|no such|不存在/i.test(msg)) failures.push(`${p}: ${r.status} ${msg}`);
    };
    for (const p of awbPaths.reverse()) check(p, await n.rpc('fs_delete', { workspace: WS, path: p }));
    if (sshPaths.length) {
      await withSshUploadEnabled(async () => {
        for (const p of sshPaths.reverse()) check(p, await n.rpc('ssh_fs_delete', { host: SSH_HOST, path: p }));
      });
    }
    assert.deepEqual(failures, [], '用例建的文件没删干净');
    await openNewDraftForProject(page, WS).catch(() => {});
    if (originalEngine) await chooseEngine(page, originalEngine).catch(() => {});
  } finally {
    await detach();
  }
});

const stream = () => page.locator('.msg-stream-items');
const draftOf = (kind) => (kind === 'AWB' ? {} : { worktree: null });

/** 在项目下开一个会话：选引擎、快模型、权限档，发第一条消息，返回会话 id。 */
async function startSession(project, engine, text, { draft = {}, permission = '完全访问' } = {}) {
  await openNewDraftForProject(page, project, draft);
  await chooseEngine(page, engine);
  await chooseModel(page, FAST_MODEL);
  await choosePermission(page, permission);
  await sendChatMessage(page, text);
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  sessions.push(id);
  return id;
}

/** 在当前会话的输入框里打一段文字（不点发送）。 */
async function typeInComposer(text) {
  const editor = page.locator('[contenteditable="true"]').first();
  await editor.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Delete');
  await editor.type(text);
}

/** 等会话这一轮跑完；期间出现审批卡就点「允许一次」（计划批准后的权限档不归本用例管）。 */
async function waitIdleAllowing(id, timeoutMs = 240_000) {
  const idle = sessionRow(page, id).getByRole('img', { name: '运行中' });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const allow = page.getByRole('button', { name: '允许一次' });
    if (await allow.count()) await press(allow.first()).catch(() => {});
    if (!(await idle.count())) return;
    await page.waitForTimeout(1000);
  }
  throw new Error(`${timeoutMs / 1000} 秒内会话 ${id} 没跑完`);
}

/** 读项目里的一个文件：AWB 走工作区，SSH 走那台主机。读不到返回 null。 */
async function readProjectFile(kind, project, rel) {
  const r = kind === 'AWB'
    ? await n.rpc('fs_read', { workspace: WS, path: rel })
    : await n.rpc('ssh_fs_read', { host: SSH_HOST, path: `${SSH_BASE}/${project}/${rel}` });
  return r.status === 200 && !r.body.error ? (r.body.result?.content ?? null) : null;
}

for (const kind of ['AWB', 'SSH']) {
  test(acc.case('D-81', `计划卡里改过计划再批准，不弹「保存失败」，agent 按改过的计划执行（${kind} 项目）`), async () => {
    const project = kind === 'AWB' ? WS : await ensureFixtureSshProject(page);
    const name = `${accName('plan')}.txt`;
    const token = accName('beta');
    const where = kind === 'AWB' ? '工作区根目录' : `SSH 主机 ${SSH_HOST} 上的项目目录 ${SSH_BASE}/${project}`;
    if (kind === 'AWB') awbPaths.push(name);
    else sshPaths.push(`${SSH_BASE}/${project}/${name}`);

    const id = await startSession(project, 'Claude', 'acc：请只回复 OK', { draft: draftOf(kind) });
    await waitSessionIdle(page, id);
    await typeInComposer('/plan');
    await page.getByText('计划模式', { exact: true }).first().click();
    await page.getByRole('button', { name: '退出计划模式' }).first().waitFor({ timeout: 10_000 });
    await sendChatMessage(page, `请为这件事出一个计划提交给我审阅，批准前不要动手：在${where}创建文件 ${name}，内容只有一行 alpha。`);

    const edit = page.getByRole('button', { name: '编辑计划' }).first();
    await edit.waitFor({ timeout: 180_000 });
    await press(edit);
    await page.locator('textarea[aria-label="编辑计划"]')
      .fill(`在${where}创建文件 ${name}，文件内容只有一行：${token}。不要做别的事。`);
    await page.waitForTimeout(2000); // 编辑停顿 500ms 后才会尝试保存
    assert.equal(await page.getByText(/^保存失败/).count(), 0, '编辑计划后不应弹「保存失败」');

    await press(page.getByRole('button', { name: '批准计划并开始编码' }).first());
    await waitIdleAllowing(id);
    const content = await readProjectFile(kind, project, name);
    assert.ok(content?.includes(token), `应按改过的计划写出 ${token}，实际内容：${content}`);
    assert.ok(!content.includes('alpha'), '不应按改之前的计划执行');
  });
}

for (const kind of ['AWB', 'SSH']) {
  test(acc.case('D-82', `回复里文件夹标签右键「下载」→ 本机拿到这个文件夹的 zip，内容和项目里一致（${kind} 项目）`), async () => {
    const project = kind === 'AWB' ? WS : await ensureFixtureSshProject(page);
    const dir = accName('dl');
    const files = { 'a.txt': `alpha ${dir}\n`, 'sub/b.txt': `beta ${dir}\n` };
    if (kind === 'AWB') {
      await n.must('fs_mkdir', { workspace: WS, path: dir });
      await n.must('fs_mkdir', { workspace: WS, path: `${dir}/sub` });
      awbPaths.push(dir, `${dir}/sub`);
      for (const [rel, content] of Object.entries(files)) {
        await n.must('fs_write', { workspace: WS, path: `${dir}/${rel}`, content });
        awbPaths.push(`${dir}/${rel}`);
      }
    } else {
      const base = `${SSH_BASE}/${project}/${dir}`;
      sshPaths.push(base, `${base}/sub`);
      for (const [rel, content] of Object.entries(files)) {
        await n.must('ssh_fs_write', { host: SSH_HOST, path: `${base}/${rel}`, content });
        sshPaths.push(`${base}/${rel}`);
      }
    }
    const zip = path.join(tmpdir(), `${dir}.zip`);
    const out = path.join(tmpdir(), `${dir}-out`);
    try {
      const id = await startSession(project, 'Claude',
        `请把冒号后面这段原样作为你的完整回复，不要改动、不要加任何其他内容，也不要调用工具：文件夹 \`${dir}/\``,
        { draft: draftOf(kind) });
      await waitSessionIdle(page, id);
      const chip = stream().locator('a').filter({ hasText: dir }).last();
      await chip.waitFor({ timeout: 30_000 });
      presetSaveDialog(zip);
      await chip.click({ button: 'right' });
      await press(page.getByRole('menuitem', { name: '下载', exact: true }).first());
      await page.getByText(/^已下载 2 个文件/).first().waitFor({ timeout: 60_000 });
      assert.ok(existsSync(zip), `本机应拿到 ${zip}`);
      execFileSync('powershell.exe', ['-NoProfile', '-Command',
        `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${out}' -Force`], { stdio: 'ignore' });
      for (const [rel, content] of Object.entries(files)) {
        const local = path.join(out, dir, ...rel.split('/'));
        assert.equal(readFileSync(local, 'utf8'), content, `zip 里的 ${rel} 应和项目里一致`);
      }
    } finally {
      rmSync(zip, { force: true });
      rmSync(out, { recursive: true, force: true });
    }
  });
}

for (const engine of ['Claude', 'Codex']) {
  test(acc.case('D-83', `自动化任务不选模型，立即运行用的是 Server 给该引擎配的默认模型（${engine}）`), async () => {
    const agent = engine === 'Claude' ? 'claude-code' : 'codex';
    const caps = await n.must('agent_capabilities', { agent });
    const models = caps.availableModels ?? caps.models ?? [];
    const startId = caps.defaultModel || caps.default_model || models[0]?.id;
    assert.ok(startId, `Server 上 ${agent} 的模型目录是空的`);
    const start = models.find((m) => m.id === startId) ?? {};
    const startNames = [startId, start.displayName, start.display_name].filter(Boolean);

    // 界面表单会替用户填上模型；留空模型只能经 agent 调自动化工具建。
    const name = accName('auto');
    automations.push(name);
    const id = await startSession(WS, engine,
      `请调用 beatrice_scheduler 的 schedule_create 建一个自动化任务，参数：name="${name}"，prompt="acc：请只回复 OK"，cronExpr="0 3 1 1 *"，timezone="Asia/Shanghai"，recurring=true，agentKind="${agent}"，silentWhenIdle=true；不要传 model、providerId、effort、workingDir。建好后用 schedule_run_now 立即运行它一次，然后只回复 DONE。`);
    await waitIdleAllowing(id);

    await closeMenus(page);
    await go(page, '#/cc-agent/scheduled');
    const cell = automationCell(page, name);
    await cell.waitFor({ timeout: 30_000 });
    await cell.click();
    await page.getByLabel('状态：成功').first().waitFor({ timeout: 180_000 });
    // 它这次运行开出的任务以同名出现在侧栏里。
    const run = page.locator('[data-sidebar-session-row="true"]').filter({ hasText: name }).first();
    await run.waitFor({ timeout: 30_000 });
    await run.click();
    const label = await page.getByRole('button', { name: /^选择模型。当前：/ }).first().getAttribute('aria-label');
    assert.ok(startNames.some((m) => label.includes(m)), `这次运行应使用 ${startNames.join(' / ')}，实际：${label}`);
  });
}

test(acc.case('D-84', '自动化任务的前置检查填一条有语法错误的命令 → 保存时报语法错误，存不进去'), async () => {
  const name = accName('auto');
  automations.push(name);
  await closeMenus(page);
  await go(page, '#/cc-agent/scheduled');
  const create = page.getByRole('button', { name: '新建自动化', exact: true }).first();
  await create.waitFor({ timeout: 30_000 });
  await press(create);
  const dialog = page.getByRole('dialog', { name: '创建自动化' });
  await dialog.getByPlaceholder('为这个自动化命名').fill(name);
  await press(dialog.locator('textarea').locator('xpath=following::button[1]'));
  await press(page.getByRole('button', { name: new RegExp(`^${WS} `) }).first());
  await dialog.locator('textarea').fill('acc：请只回复 OK');
  await press(dialog.getByRole('checkbox', { name: '启用' }).first());
  await dialog.getByPlaceholder('node scripts/schedule-checks/check.mjs').fill('echo "acc-unterminated');
  await press(dialog.getByRole('button', { name: '创建自动化' }));

  await page.getByText(/syntax error/i).first().waitFor({ timeout: 30_000 });
  assert.ok(await dialog.isVisible(), '语法错误时表单应留着，不当作保存成功');
  await press(dialog.getByRole('button', { name: '关闭', exact: true }).first());
  await go(page, '#/cc-agent/scheduled');
  await page.waitForTimeout(2000);
  assert.equal(await automationCell(page, name).count(), 0, '有语法错误的自动化任务不应存进去');
});

for (const engine of ['Claude', 'Codex']) {
  test(acc.case('D-85', `agent 正在回复时输入 /goal 开启目标 → 这一轮结束后目标仍在进行，没有变成已暂停（${engine}）`), async () => {
    const marker = accName('slept');
    const goal = accName('goal');
    const id = await startSession(WS, engine, `请用 shell 执行命令 sleep 30，执行完后只回复 ${marker}`);
    await sessionRow(page, id).getByRole('img', { name: '运行中' }).waitFor({ timeout: 60_000 });
    await page.waitForTimeout(5000);
    assert.equal(await stream().getByText(marker).count(), 0, '设目标时上一轮应还在跑');

    await typeInComposer(`/goal 只回复一行 ${goal}，回复后目标即达成`);
    await page.keyboard.press('Enter');
    const clear = page.getByRole('button', { name: '清除目标' }).first();
    await clear.waitFor({ timeout: 30_000 });
    try {
      await stream().getByText(marker).first().waitFor({ timeout: 180_000 });
      // 上一轮结束后：目标不能被当成用户接管暂停，要接着发出目标首轮（消息流里出现带目标文字的那条）。
      const deadline = Date.now() + 90_000;
      let started = false;
      while (Date.now() < deadline) {
        assert.equal(await page.getByRole('button', { name: '继续目标' }).count(), 0, '上一轮结束后目标不应变成已暂停');
        if (await stream().getByText(goal).count()) { started = true; break; }
        await page.waitForTimeout(500);
      }
      assert.ok(started, '上一轮结束后应接着发出目标首轮');
    } finally {
      if (await clear.count()) await press(clear).catch(() => {});
      await waitSessionIdle(page, id).catch(() => {});
    }
  });
}

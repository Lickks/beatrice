// 聊天：D-09 发消息 → 出现用户气泡，随后流式出现回复 [双]（SSH 项目的一半在夜间档）。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  NIGHTLY, acc, app, chooseEngine, chooseModel, currentEngine, deleteSession, detach, ensureFixtureProject,
  ensureFixtureSshProject, openNewDraftForProject, sendChatMessage, sessionRow, waitSessionIdle,
} from './desktop.mjs';

/** 两个引擎的模型目录里都有、出字快的模型。 */
const FAST_MODEL = 'glm-5.3-flash';
let page;
let WS;
let originalEngine;
const created = [];

before(async () => {
  ({ page } = await app());
  WS = await ensureFixtureProject(page);
  await openNewDraftForProject(page, WS);
  originalEngine = await currentEngine(page);
});

after(async () => {
  try {
    for (const id of created) await deleteSession(page, id).catch(() => {});
    await openNewDraftForProject(page, WS).catch(() => {});
    if (originalEngine) await chooseEngine(page, originalEngine).catch(() => {});
  } finally {
    await detach();
  }
});

/** 一道随机加法：答案不在提问里出现，页面上出现答案只能是模型真回复了。 */
function question() {
  const a = 1000 + Math.floor(Math.random() * 8000);
  const b = 1000 + Math.floor(Math.random() * 8000);
  return { text: `请计算 ${a} 加 ${b}，只回复结果数字，不要任何其他内容。`, answer: String(a + b) };
}

async function askInNewSession(engine, project = WS, draft = {}) {
  await openNewDraftForProject(page, project, draft);
  await chooseEngine(page, engine);
  await chooseModel(page, FAST_MODEL);
  const q = question();
  await sendChatMessage(page, q.text);
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  return { id, q };
}

for (const engine of ['Claude', 'Codex']) {
  test(acc.case('D-09', `发消息后出现用户气泡和流式回复（${engine} · AWB 项目）`), async () => {
    const { id, q } = await askInNewSession(engine);
    await page.getByText(q.text, { exact: true }).first().waitFor();
    await page.getByText(q.answer).first().waitFor({ timeout: 120_000 });
    await waitSessionIdle(page, id);
    assert.equal(await sessionRow(page, id).count(), 1, '会话应出现在侧栏');
  });
}

for (const engine of ['Claude', 'Codex']) {
  test(acc.case('D-09', `发消息后出现用户气泡和流式回复（${engine} · SSH 项目）`), { skip: !NIGHTLY && '夜间档' }, async () => {
    const { id, q } = await askInNewSession(engine, await ensureFixtureSshProject(page), { worktree: null });
    await page.getByText(q.text, { exact: true }).first().waitFor();
    await page.getByText(q.answer).first().waitFor({ timeout: 120_000 });
    await waitSessionIdle(page, id);
    assert.equal(await sessionRow(page, id).count(), 1, '会话应出现在侧栏');
  });
}

const nightly = { skip: !NIGHTLY && '夜间档' };

/** 当前会话里等到回复区出现某段文字。 */
async function waitReply(text, timeout = 120_000) {
  await page.getByText(text).first().waitFor({ timeout });
}

test(acc.case('D-10', '生成中点停止：流式中断，可以接着发'), nightly, async () => {
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, 'Claude');
  await chooseModel(page, FAST_MODEL);
  await sendChatMessage(page, '请从 1 数到 400，每行一个数字，不要省略，不要说别的。');
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  const stop = page.getByRole('button', { name: '停止生成' });
  await page.getByText(/^\s*20\s*$/).first().waitFor({ timeout: 120_000 }); // 已经开始出字
  await stop.click();
  await stop.waitFor({ state: 'detached', timeout: 15_000 });
  // 停下后数字不再往上涨（页面上别的状态文字会变，只看数到了几）。
  const maxShown = async () => Math.max(0, ...((await page.locator('main').first().innerText()).match(/^\s*\d{1,3}\s*$/gm) ?? []).map(Number));
  const before = await maxShown();
  await page.waitForTimeout(3000);
  assert.equal(await maxShown(), before, '点停止后回复不应再继续往下数');
  assert.ok(before < 400, `不应数到 400（停在 ${before}）`);
  // 停下后可以接着发。
  const q = question();
  await sendChatMessage(page, q.text);
  await waitReply(q.answer);
});

test(acc.case('D-11', '上传附件后提问，agent 能读到附件内容（AWB 项目）'), nightly, async () => {
  const { writeFileSync, mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const secret = `ACC-${Math.random().toString(36).slice(2, 10).toUpperCase()}`;
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'acc-')), 'acc-attach.txt');
  writeFileSync(file, `附件里的暗号是 ${secret}\n`);
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, 'Claude');
  await chooseModel(page, FAST_MODEL);
  // 附件入口在 @ 面板第一项「添加文件、图片或视频…」，由应用自己弹文件选择框。
  const editor = page.locator('[contenteditable="true"]').first();
  await editor.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Delete');
  await editor.type('@');
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByText('添加文件、图片或视频…', { exact: true }).first().click(),
  ]);
  await chooser.setFiles(file);
  // 选完附件出现在输入框上（附件卡的按钮名是「Preview <文件名>」）。
  await page.getByRole('button', { name: /acc-attach\.txt/ }).first().waitFor({ timeout: 30_000 });
  await sendChatMessage(page, '附件里的暗号是什么？只回复暗号本身。');
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  created.push(page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1]);
  await waitReply(secret);
});

test(acc.case('D-12', '输入 @ 选文件插入引用，agent 能读到这个文件'), nightly, async () => {
  const n = await (await import('./desktop.mjs')).node();
  const secret = `ACC-${Math.random().toString(36).slice(2, 10).toUpperCase()}`;
  const name = `acc-mention-${secret.slice(4).toLowerCase()}.txt`;
  await n.must('fs_write', { workspace: WS, path: name, content: `文件里的暗号是 ${secret}\n` });
  try {
    await openNewDraftForProject(page, WS);
    await chooseEngine(page, 'Claude');
    await chooseModel(page, FAST_MODEL);
    const editor = page.locator('[contenteditable="true"]').first();
    await editor.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Delete');
    await editor.type(`@${name.slice(0, 14)}`);
    await page.getByText(name).first().click();
    await editor.type(' 这个文件里的暗号是什么？只回复暗号本身。');
    await page.getByRole('button', { name: '发送消息' }).click();
    await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
    created.push(page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1]);
    await waitReply(secret);
  } finally {
    await n.rpc('fs_delete', { workspace: WS, path: name });
  }
});

test(acc.case('D-29', '会话里切换模型后发消息，这条用的是新模型（Claude）'), nightly, async () => {
  const n = await (await import('./desktop.mjs')).node();
  const turnsOf = async (model) => ((await n.must('operator_usage', { days: 1, slim: true })).daily_by_model ?? [])
    .filter((p) => p.model === model).reduce((a, p) => a + (p.turns ?? 0), 0);
  const { id, q } = await askInNewSession('Claude');
  await waitReply(q.answer);
  await waitSessionIdle(page, id);
  const other = 'gpt-5.6-terra'; // lab 网关的 Claude 通道上 deepseek-flash 不通，换一个能用的
  const before = await turnsOf(other);
  await chooseModel(page, other);
  const q2 = question();
  await sendChatMessage(page, q2.text);
  await waitReply(q2.answer);
  await waitSessionIdle(page, id);
  const deadline = Date.now() + 20_000;
  let after = before;
  while (Date.now() < deadline && (after = await turnsOf(other)) <= before) await page.waitForTimeout(1000);
  assert.ok(after > before, `切到 ${other} 后发的这条应记在 ${other} 名下（Server 用量 ${before} → ${after}）`);
});

for (const [kind, gate] of [['AWB', {}], ['SSH', nightly]]) {
  test(acc.case('D-30', `工作区外的新文件右键在侧边栏文件浏览器中打开（${kind} 项目）`), gate, async () => {
    const n = await (await import('./desktop.mjs')).node();
    const secret = `ACC-${Math.random().toString(36).slice(2, 10).toUpperCase()}`;
    // 家目录下、不在任何工作区里。文件名固定、每次覆盖，只留这一个文件。
    // 终端 /term 沙箱里的家目录是临时挂载，只能经 /fs/operator/put 写。
    const { personal_root: root } = await n.must('whoami');
    const absDir = `${root}/home/acc-outside`;
    const name = 'acc-outside.txt';
    const absPath = `${absDir}/${name}`;
    await n.writeOperatorFile(absPath, `外部文件暗号 ${secret}\n`);
    const project = kind === 'AWB' ? WS : await ensureFixtureSshProject(page);
    await openNewDraftForProject(page, project, kind === 'AWB' ? {} : { worktree: null });
    await chooseEngine(page, 'Claude');
    await chooseModel(page, FAST_MODEL);
    // 目录和文件名分开给：完整路径只会出现在 agent 的回复里。
    await sendChatMessage(page, `目录 ${absDir} 下有个文件叫 ${name}。请只回复它的完整绝对路径，用一对反引号包成行内代码，不要任何其他内容，也不要调用工具。`);
    await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
    const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
    created.push(id);
    const chip = page.locator('code[role="button"]').filter({ hasText: absPath }).first();
    await chip.waitFor({ timeout: 120_000 });
    await waitSessionIdle(page, id);
    await chip.click({ button: 'right' });
    await page.getByRole('menuitem', { name: '在侧边栏文件浏览器中打开' }).first().click();
    await page.getByText(`外部文件暗号 ${secret}`).first().waitFor({ timeout: 30_000 });
    assert.equal(await page.getByText('不在当前任务工作目录内').count(), 0, '不应再提示文件不在工作区');
  });
}

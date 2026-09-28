// 审批：D-14 运行中切到「默认权限」后下一次越界操作弹审批；D-15 审批卡显示工具与参数，Enter 允许 / Esc 拒绝分别生效。[双]
// 触发审批的操作：让 agent 在家目录（工作区外）写文件；结果经节点接口读家目录独立核对。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  NIGHTLY, acc, accName, app, chooseEngine, chooseModel, choosePermission, currentEngine, deleteSession, detach,
  ensureFixtureProject, node, openNewDraftForProject, sendChatMessage, waitSessionIdle,
} from './desktop.mjs';

const FAST_MODEL = 'glm-5.3-flash';
const nightly = { skip: !NIGHTLY && '夜间档' };
let page;
let n;
let WS;
let HOME;
let originalEngine;
const created = [];

before(async () => {
  ({ page } = await app());
  n = await node();
  WS = await ensureFixtureProject(page);
  HOME = `${(await n.must('whoami')).personal_root}/home`;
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

async function newSessionWith(engine, permission, text) {
  await openNewDraftForProject(page, WS);
  await chooseEngine(page, engine);
  await chooseModel(page, FAST_MODEL);
  await choosePermission(page, permission);
  await sendChatMessage(page, text);
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  created.push(id);
  return id;
}

const writeHome = (name, secret) => `请用工具在 ${HOME}/${name} 写一个文件，内容只有一行 ${secret}。写完只回复 DONE。`;
const approvalCard = () => page.getByRole('button', { name: '允许一次' }).first();

for (const engine of ['Claude', 'Codex']) {
  test(acc.case('D-14', `运行中切到「默认权限」后越界写文件会弹审批（${engine}）`), nightly, async () => {
    const id = await newSessionWith(engine, '完全访问', '只回复 OK。');
    await page.getByText('OK', { exact: true }).first().waitFor({ timeout: 120_000 });
    await waitSessionIdle(page, id);
    await choosePermission(page, '默认权限');
    const name = `${accName('d14')}.txt`;
    await sendChatMessage(page, writeHome(name, 'd14'));
    await approvalCard().waitFor({ timeout: 120_000 });
    await page.keyboard.press('Escape');
  });

  test(acc.case('D-15', `审批卡显示工具与参数，Enter 允许、Esc 拒绝分别生效（${engine}）`), nightly, async () => {
    const allowName = `${accName('d15a')}.txt`;
    const allowSecret = accName('ok');
    const id = await newSessionWith(engine, '默认权限', writeHome(allowName, allowSecret));
    await approvalCard().waitFor({ timeout: 120_000 });
    await page.getByText(allowName).first().waitFor(); // 卡上能看到这次要写的路径
    await page.keyboard.press('Enter');
    const deadline = Date.now() + 60_000;
    let content = null;
    while (Date.now() < deadline && !(content = await n.readOperatorFile(`${HOME}/${allowName}`))?.includes(allowSecret)) {
      await page.waitForTimeout(1000);
    }
    assert.ok(content?.includes(allowSecret), `允许后家目录里应出现 ${allowName}`);
    // agent 写完可能还想做后续操作（比如读回检查）再次请求审批：这一轮里一律允许，直到结束。
    while (await approvalCard().waitFor({ timeout: 5000 }).then(() => true, () => false)) await page.keyboard.press('Enter');
    await waitSessionIdle(page, id);

    const denyName = `${accName('d15d')}.txt`;
    await sendChatMessage(page, writeHome(denyName, 'deny'));
    await approvalCard().waitFor({ timeout: 120_000 });
    await page.keyboard.press('Escape');
    // 拒绝后 agent 可能换个办法再试：这一轮里一律拒绝，直到结束。
    while (await approvalCard().waitFor({ timeout: 5000 }).then(() => true, () => false)) await page.keyboard.press('Escape');
    await waitSessionIdle(page, id);
    assert.equal(await n.readOperatorFile(`${HOME}/${denyName}`), null, '拒绝后不应写出文件');
    // 拒绝后会话还能继续。
    // 用随机加法题：让模型「只回复某个词」时它可能翻译成中文。
    const a = 1000 + Math.floor(Math.random() * 8000);
    const b = 1000 + Math.floor(Math.random() * 8000);
    await sendChatMessage(page, `请计算 ${a} 加 ${b}，只回复结果数字，不要任何其他内容。`);
    await page.getByText(String(a + b)).first().waitFor({ timeout: 120_000 });
  });
}

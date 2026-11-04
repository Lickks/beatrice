// D-1991：协同 Worker 面板的「排队消息」能打开，不报 leadSessionId required。
// D-1992：Claude 引擎选 Gemini 模型，加载 beatrice_docs 的 make_xlsx 后仍能正常回复（网关不再因 schema 里的 null 类型 400）。
// 两条都要真实模型一轮，周档：ACC_WEEKLY=1 ACC_CASE=D-1991 bash acceptance/ci/desktop_test.sh acceptance/desktop/collabqueue.test.mjs
import assert from 'node:assert/strict';
import {
  WEEKLY, acc, after, app, before, chooseEngine, chooseModel, choosePermission, deleteSession, detach,
  ensureFixtureProject, openNewDraftForProject, press, seen, sendChatMessage, test, waitSessionIdle,
} from './desktop.mjs';

const weekly = { skip: !WEEKLY && '每周档', timeout: 600_000 };
let page;
let project;

before(async () => {
  if (!WEEKLY) return;
  ({ page } = await app());
  project = await ensureFixtureProject(page);
});
after(async () => { await detach(); });

const streamText = () => page.locator('.msg-stream-items').first().innerText();

async function startSession(model, text) {
  await openNewDraftForProject(page, project, { worktree: false });
  await chooseEngine(page, 'Claude');
  await chooseModel(page, model);
  await choosePermission(page, '完全访问');
  await sendChatMessage(page, text);
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 60_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  await waitSessionIdle(page, id);
  return id;
}

test(acc.case('D-1991', '协同 Worker 面板打开「排队消息」→ 显示列表，不报 leadSessionId required'), weekly, async () => {
  let lead;
  try {
    lead = await startSession('glm-5.3-flash', 'acc 验收：只调用一次 cindy_orca 的 start_team，worker_permission_mode 填 auto。不创建 Worker、不改文件、不结束团队，只回复 acc-team-ready。');
    await seen(page.getByRole('button', { name: '创建新 Worker', exact: true }).first(), '开启协同后没有 Worker 面板', 30_000);
    await press(page.getByRole('button', { name: '排队消息', exact: true }).first());
    await seen(page.getByText('没有排队消息', { exact: true }).first(), '排队消息弹层没有显示列表', 10_000);
    const body = await page.locator('body').innerText();
    assert.ok(!body.includes('leadSessionId required'), '打开排队消息仍报 leadSessionId required');
  } finally {
    if (lead) {
      await sendChatMessage(page, 'acc 验收：只调用一次 cindy_orca 的 end_team，只回复 acc-team-ended。');
      await waitSessionIdle(page, lead);
      await deleteSession(page, lead);
    }
  }
});

test(acc.case('D-1992', 'Claude 引擎 + Gemini 模型加载 make_xlsx 后正常回复，不报 schema type 400'), weekly, async () => {
  let id;
  try {
    id = await startSession('gemini-3.8-flash', 'acc 验收：先用 ToolSearch 加载 mcp__beatrice_docs__make_xlsx（只加载，不调用，不写文件），然后只回复 acc-gemini-ok。');
    const text = await streamText();
    assert.ok(!text.includes("didn't specify the schema type field"), 'Gemini 仍因工具 schema 被网关拒绝');
    assert.ok(text.includes('acc-gemini-ok'), `Gemini 没有正常回复：${text.slice(-500)}`);
  } finally {
    if (id) await deleteSession(page, id);
  }
});

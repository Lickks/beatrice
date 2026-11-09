// Team · Solo 会话以用户本人身份操作团队空间（桌面）。
// D-1800 设置 → 工具 → 内置工具里的「团队空间」开关能切换并持久（服务端 /team/v1/me 的 solo_team_tools）。
// D-1801 Solo 会话里让 AI 建任务，Team 里出现这条任务、创建人是登录账号本人 [双][A/S]。
// D-2259 Solo 里连问 5 个列任务的问题，卡片旁不再重复任务标题。
// D-2248 Solo 回复里提到刚建的任务 → 显示成任务卡片，点了进 Team 的任务详情 [双][A/S]；D-2249 不用工具时裸写的编号按前缀变卡片。
// 团队空间、任务经控制面对外接口准备，收尾经接口删空间、删会话。
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  CP_URL, PASSWORD, TEAM_MODEL, USER, WEEKLY, acc, accName, after, app, before, chooseCodexGpt6Model, chooseEngine, chooseModel,
  choosePermission, closeMenus, currentEngine, deleteSession, detach, ensureFixtureProject, ensureFixtureSshProject, go,
  openNewDraftForProject, press, sendChatMessage, teamRefEchoes, test, waitSessionIdle,
} from './desktop.mjs';

const weekly = { skip: !WEEKLY && '每周档' };
let page;
let WS;
let me;
let originalEngine;
const sessions = [];
const spaces = [];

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

before(async () => {
  ({ page } = await app());
  const r = await api('POST', '/auth/login', { body: { username: USER, password: PASSWORD } });
  me = { token: String(r.node_token), id: String(r.user.id) };
  WS = await ensureFixtureProject(page);
  await openNewDraftForProject(page, WS);
  originalEngine = await currentEngine(page);
});

after(async () => {
  const errors = [];
  const attempt = async (fn) => { try { await fn(); } catch (error) { errors.push(error); } };
  try {
    // 开关恢复成默认（开）
    await attempt(() => api('PATCH', '/team/v1/me', { token: me.token, body: { solo_team_tools: true } }));
    for (const id of sessions) await attempt(() => deleteSession(page, id));
    for (const id of spaces) await attempt(() => api('DELETE', `/team/v1/spaces/${id}`, { token: me.token }));
    await openNewDraftForProject(page, WS).catch(() => {});
    if (originalEngine) await chooseEngine(page, originalEngine).catch(() => {});
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾失败');
});

const soloTools = async () => (await api('GET', '/team/v1/me', { token: me.token })).solo_team_tools;

test(acc.case('D-1800', '设置 → 工具里的「团队空间」默认开，切换后服务端设置跟着变，重新打开设置页仍是切换后的状态'), async () => {
  await api('PATCH', '/team/v1/me', { token: me.token, body: { solo_team_tools: true } });
  await closeMenus(page);
  await go(page, '#/settings?tab=builtin-tools');
  const sw = page.getByRole('switch', { name: '切换 团队空间 工具', exact: true });
  await sw.waitFor({ timeout: 15_000 });
  assert.equal(await sw.getAttribute('aria-checked'), 'true', '默认应是开');
  await press(sw);
  const deadline = Date.now() + 10_000;
  while ((await soloTools()) !== false && Date.now() < deadline) await page.waitForTimeout(300);
  assert.equal(await soloTools(), false, '点关后服务端 solo_team_tools 应为 false');
  await go(page, '#/cc-agent');
  await go(page, '#/settings?tab=builtin-tools');
  const again = page.getByRole('switch', { name: '切换 团队空间 工具', exact: true });
  await again.waitFor({ timeout: 15_000 });
  assert.equal(await again.getAttribute('aria-checked'), 'false', '重新打开设置页应仍是关');
  await press(again);
  const back = Date.now() + 10_000;
  while ((await soloTools()) !== true && Date.now() < back) await page.waitForTimeout(300);
  assert.equal(await soloTools(), true, '点开后服务端应恢复为 true');
});

async function runCase(engine, project, opts) {
  const space = await api('POST', '/team/v1/spaces', { token: me.token, body: { name: accName('solo'), slug: accName('solo') } });
  spaces.push(space.id);
  const title = `acc-solo-${randomBytes(3).toString('hex')}`;
  await api('PATCH', '/team/v1/me', { token: me.token, body: { solo_team_tools: true } });
  await openNewDraftForProject(page, project, opts);
  await chooseEngine(page, engine);
  if (engine === 'Codex') await chooseCodexGpt6Model(page);
  else await chooseModel(page, TEAM_MODEL);
  await choosePermission(page, '完全访问');
  await sendChatMessage(page, `用 beatrice_team 的工具，在团队空间「${space.name}」里新建一个任务，标题就叫 ${title}，建好后只回复 DONE。`);
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  sessions.push(id);
  await waitSessionIdle(page, id, 300_000);

  const issues = await api('GET', `/team/v1/spaces/${space.id}/issues`, { token: me.token });
  const hit = issues.issues.find((i) => i.title === title);
  assert.ok(hit, `Solo 会话（${engine}）没有在团队空间里建出任务 ${title}`);
  assert.deepEqual([hit.creator_type, hit.creator_id], ['member', me.id], '任务创建人应是登录账号本人');
  // Team 页面上能看到
  await go(page, `#/team/${space.id}/issues/${hit.id}`);
  await page.getByText(title).first().waitFor({ timeout: 15_000 });
}

for (const engine of ['Claude', 'Codex']) {
  test(acc.case('D-1801', `Solo 会话里让 AI 建任务，Team 里出现这条任务、创建人是本人（${engine} · AWB 项目）`), weekly, async () => {
    await runCase(engine, WS, {});
  });
  test(acc.case('D-1801', `Solo 会话里让 AI 建任务，Team 里出现这条任务、创建人是本人（${engine} · SSH 项目）`), weekly, async () => {
    await runCase(engine, await ensureFixtureSshProject(page), { worktree: null });
  });
}

/** 任务前缀独一无二的 acc- 团队空间（Solo 的裸编号只认只属于一个空间的前缀） */
async function uniquePrefixSpace() {
  const prefix = `Q${randomBytes(3).toString('hex').toUpperCase()}`;
  const space = await api('POST', '/team/v1/spaces', { token: me.token, body: { name: accName('ref'), slug: accName('ref'), issue_prefix: prefix } });
  spaces.push(space.id);
  return { space, prefix };
}

async function soloAsk(project, opts, engine, text) {
  await api('PATCH', '/team/v1/me', { token: me.token, body: { solo_team_tools: true } });
  await openNewDraftForProject(page, project, opts);
  await chooseEngine(page, engine);
  if (engine === 'Codex') await chooseCodexGpt6Model(page);
  else await chooseModel(page, TEAM_MODEL);
  await choosePermission(page, '完全访问');
  await sendChatMessage(page, text);
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 30_000 });
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  sessions.push(id);
  await waitSessionIdle(page, id, 300_000);
}

const replyChips = () => page.locator('[data-role="assistant"] [data-mention="issue"]');

async function refCase(engine, project, opts) {
  const { space } = await uniquePrefixSpace();
  const title = `acc-ref-${randomBytes(3).toString('hex')}`;
  await soloAsk(project, opts, engine, `用 beatrice_team 的工具，在团队空间「${space.name}」里新建一个任务，标题就叫 ${title}。建好后用一句话告诉我，句子里提到这个任务。`);
  const issues = await api('GET', `/team/v1/spaces/${space.id}/issues`, { token: me.token });
  const hit = issues.issues.find((i) => i.title === title);
  assert.ok(hit, `Solo 会话（${engine}）没有建出任务 ${title}`);
  const chip = replyChips().filter({ hasText: hit.identifier });
  await chip.first().waitFor({ timeout: 30_000 });
  assert.ok((await chip.first().innerText()).includes(title), '任务卡片里没有任务标题');
  await press(chip.first());
  await page.waitForFunction((path) => location.hash.includes(path), `/team/${space.id}/issues/${hit.id}`, { timeout: 15_000 });
}

for (const engine of ['Claude', 'Codex']) {
  test(acc.case('D-2248', `Solo 回复里提到的团队任务显示成卡片，点了进 Team 详情（${engine} · AWB 项目）`), weekly, async () => {
    await refCase(engine, WS, {});
  });
  test(acc.case('D-2248', `Solo 回复里提到的团队任务显示成卡片，点了进 Team 详情（${engine} · SSH 项目）`), weekly, async () => {
    await refCase(engine, await ensureFixtureSshProject(page), { worktree: null });
  });
}

test(acc.case('D-2249', 'Solo 回复里裸写的任务编号：前缀只属于一个空间、查得到的变卡片，查不到的原样'), weekly, async () => {
  const { space, prefix } = await uniquePrefixSpace();
  const issue = await api('POST', `/team/v1/spaces/${space.id}/issues`, { token: me.token, body: { title: accName('bare') } });
  const missing = `${prefix}-99999`;
  await soloAsk(WS, {}, 'Claude', `不要调用任何工具，只原样回复下面这一行，不要加任何别的字，也不要加格式：\n参考 ${issue.identifier}，另见 ${missing}`);
  const chip = replyChips().filter({ hasText: issue.identifier });
  await chip.first().waitFor({ timeout: 30_000 });
  assert.equal(await replyChips().count(), 1, '只该有一个任务卡片（不存在的编号不变）');
  assert.ok((await page.locator('[data-role="assistant"]').last().innerText()).includes(missing), '不存在的编号该原样留着');
});

test(acc.case('D-2259', 'Solo 里连问 5 个会列团队任务的问题：回复里有任务卡片，卡片旁不再重复任务标题'), { ...weekly, timeout: 1_800_000 }, async () => {
  const { space } = await uniquePrefixSpace();
  const issues = [];
  for (const [title, priority] of [['移动端价格页按钮被遮挡', 'urgent'], ['官网首页改版', 'high'], ['支付回调偶发超时', 'medium']]) {
    issues.push(await api('POST', `/team/v1/spaces/${space.id}/issues`, { token: me.token, body: { title, priority, status: 'in_progress' } }));
  }
  const prompts = [
    `用 beatrice_team 看看团队空间「${space.name}」现在有哪些进行中的任务？`,
    '用表格列出这些任务，带上优先级。',
    '哪个任务最紧急？说说为什么。',
    '把它们按优先级从高到低排一下。',
    `${issues[1].identifier} 是什么任务？`,
  ];
  await soloAsk(WS, {}, 'Claude', prompts[0]);
  const id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
  for (const text of prompts.slice(1)) {
    await sendChatMessage(page, text);
    await page.waitForTimeout(2000);
    await waitSessionIdle(page, id, 300_000);
  }
  const refs = issues.map((x) => ({ identifier: x.identifier, title: x.title }));
  let last;
  const deadline = Date.now() + 20_000;
  do {
    last = await teamRefEchoes(page, refs);
    if (last.chips >= prompts.length && !last.echoes.length) break;
    await page.waitForTimeout(500);
  } while (Date.now() < deadline);
  console.log(`D-2259 卡片 ${last.chips} 张，重复 ${last.echoes.length} 处，溢出 ${last.overflow} 张`);
  assert.ok(last.chips >= prompts.length, `5 条回复里一共只有 ${last.chips} 张任务卡片`);
  assert.deepEqual(last.echoes, [], '卡片旁又写了一遍任务标题');
  assert.equal(last.overflow, 0, '有任务卡片超出了回复区');
});

// Team · 聊天工具渠道（ADR-0043）：D-2273 员工详情「能力 → 集成」连接 / 断开泛微、钉钉；
// D-2272 设置「消息渠道」按平台列出连了机器人的数字员工，能直接断开。
// 开头经管理端接口打开钉钉、泛微（没有泛微桥接令牌就临时配一个），收尾还原。lab 没有真的钉钉应用和 E10 插件，
// 连上后状态是「连接中」或「连接出错」。
// 团队空间、数字员工经控制面对外接口准备；收尾删空间，再删数字员工的 AI 账号。
import assert from 'node:assert/strict';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, seen, TEAM_MODEL, test, USER } from './desktop.mjs';

let page;
let switches;
let ownBridgeToken = false;
/** 机器人连上后，lab 里连不到真的钉钉 / E10，状态停在这两个之一 */
const NOT_LIVE = /^(连接中|连接出错)$/;
const cleanups = [];
const aiUsers = [];

async function must(method, path, { token, body } = {}) {
  const res = await fetch(`${CP_URL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error(`${method} ${path} 失败: ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
  return json.result;
}

async function prepare() {
  const token = String((await must('POST', '/auth/login', { body: { username: USER, password: PASSWORD } })).node_token);
  const name = accName('team');
  const space = await must('POST', '/team/v1/spaces', { token, body: { name, slug: name } });
  cleanups.push(() => must('DELETE', `/team/v1/spaces/${space.id}`, { token }));
  const ids = (await must('GET', `/team/v1/spaces/${space.id}/models?engine=claude`, { token })).models.map((m) => m.id);
  const model = ids.includes(TEAM_MODEL) ? TEAM_MODEL : ids[0];
  const emp = await must('POST', `/team/v1/spaces/${space.id}/employees`, {
    token, body: { name: accName('emp'), engine: 'claude', model },
  });
  aiUsers.push(emp.username);
  return { token, space, emp };
}

before(async () => {
  switches = await admin('admin_channel_settings_get');
  ownBridgeToken = !switches.weaver_bridge_token_configured;
  await admin('admin_channel_settings_set', {
    dingtalk: true, weaver: true, ...(ownBridgeToken ? { weaver_bridge_token: 'acc-weaver-bridge-token-0001' } : {}),
  });
  ({ page } = await app());
});
after(async () => {
  const errors = [];
  for (const fn of cleanups.reverse()) {
    try { await fn(); } catch (error) { errors.push(error); }
  }
  for (const username of aiUsers) {
    try {
      await admin('admin_operator_node_data_cleanup', { name: username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] });
      await admin('admin_operator_delete', { name: username });
    } catch (error) { errors.push(error); }
  }
  if (switches) {
    try {
      await admin('admin_channel_settings_set', {
        dingtalk: switches.dingtalk, weaver: switches.weaver, ...(ownBridgeToken ? { weaver_bridge_token: '' } : {}),
      });
    } catch (error) { errors.push(error); }
  }
  try {
    if (page) await go(page, '#/cc-agent');
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾失败');
});

test(acc.case('D-2273', '员工详情「能力 → 集成」：钉钉、泛微各一行；泛微回调密钥不足 8 位时连接按不了，弹窗里给出 E10 回调地址；填够后连上显示「连接中」或「连接出错」；断开要先确认，断开后回到「未连接」'), async () => {
  const { token, space, emp } = await prepare();
  await go(page, `#/team/${space.id}/employees/${emp.id}`);
  await press(page.getByRole('tab', { name: '能力', exact: true }));
  await press(page.getByRole('tab', { name: '集成', exact: true }));
  const ding = page.getByTestId('channel-dingtalk');
  const weaver = page.getByTestId('channel-weaver');
  await seen(ding.getByText('钉钉', { exact: true }), '集成页签里没有钉钉那一行');
  await seen(weaver.getByText('未连接', { exact: true }), '泛微那一行没写「未连接」');

  await press(weaver.getByRole('button', { name: '连接', exact: true }));
  const dialog = page.getByRole('dialog', { name: '连接泛微 E10' });
  await seen(dialog.getByText(/^https?:\/\/\S+\/team\/hooks\/weaver\/callback$/), '弹窗里没给出 E10 机器人要填的回调地址');
  await dialog.getByLabel('机器人 Token', { exact: true }).fill('acc-robot-token');
  await dialog.getByLabel('回调密钥', { exact: true }).fill('short');
  const submit = dialog.getByRole('button', { name: '连接', exact: true });
  assert.equal(await submit.isDisabled(), true, '回调密钥不足 8 位时还能点连接');
  await dialog.getByLabel('回调密钥', { exact: true }).fill(accName('cb'));
  await press(submit);
  await dialog.waitFor({ state: 'hidden' });
  await seen(weaver.getByText(NOT_LIVE), '连上泛微后状态不是「连接中」或「连接出错」');
  const listed = await must('GET', `/team/v1/employees/${emp.id}/channels`, { token });
  assert.deepEqual(listed.map((c) => c.channel_type), ['weaver']);

  await press(weaver.getByRole('button', { name: '断开', exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '断开', exact: true }));
  await seen(weaver.getByText('未连接', { exact: true }), '断开后泛微没回到「未连接」');
  assert.deepEqual(await must('GET', `/team/v1/employees/${emp.id}/channels`, { token }), []);
});

test(acc.case('D-2272', '设置「消息渠道」：钉钉页签列出连了钉钉的数字员工（头像、名字、AppKey、连接中或连接出错），泛微页签为空；断开后钉钉也空了'), async () => {
  const { token, space, emp } = await prepare();
  const appKey = accName('ak');
  await must('POST', `/team/v1/employees/${emp.id}/channels`, {
    token, body: { channel_type: 'dingtalk', config: { app_key: appKey, app_secret: 'acc-secret' } },
  });
  await go(page, `#/settings?space=${space.id}&team=channels`);
  await page.getByRole('heading', { name: '消息渠道', exact: true }).waitFor();
  const row = page.getByTestId('channel-installation');
  await seen(row.getByText(emp.name, { exact: true }), '消息渠道里没列出连了钉钉的员工');
  await seen(row.getByText(`AppKey ${appKey}`, { exact: false }), '行里没有 AppKey');
  await seen(row.getByText(NOT_LIVE), '行里没有「连接中」或「连接出错」');
  await press(page.getByRole('tab', { name: /^泛微 E10/ }));
  await seen(page.getByText('还没有数字员工连接泛微 E10', { exact: true }), '泛微页签不是空的');
  await press(page.getByRole('tab', { name: /^钉钉/ }));
  await press(row.getByRole('button', { name: '断开', exact: true }));
  await press(page.getByRole('alertdialog').getByRole('button', { name: '断开', exact: true }));
  await seen(page.getByText('还没有数字员工连接钉钉', { exact: true }), '断开后钉钉页签还有这一行');
});

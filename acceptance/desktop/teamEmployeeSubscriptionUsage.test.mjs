import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, TEAM_MODEL, test, USER } from './desktop.mjs';

let page;
let token;
let space;

async function request(method, path, body) {
  const response = await fetch(`${CP_URL}${path}`, {
    method,
    signal: AbortSignal.timeout(70_000),
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json();
  assert.equal(response.ok, true, `${method} ${path}: ${response.status}`);
  return payload.result ?? payload;
}

before(async () => {
  ({ page } = await app());
  const login = await request('POST', '/auth/login', { username: USER, password: PASSWORD });
  token = login.node_token;
});

after(async () => {
  try {
    if (space) await request('DELETE', `/team/v1/spaces/${space.id}`);
  } finally {
    await detach();
  }
});

test(acc.case('D-2352', '数字员工概览读取所在节点的两个共享订阅配额'), async () => {
  const name = accName('employee-subscription');
  space = await request('POST', '/team/v1/spaces', { name, slug: name });
  const employee = await request('POST', `/team/v1/spaces/${space.id}/employees`, {
    name, engine: 'claude', model: TEAM_MODEL,
  });
  const path = `/team/v1/employees/${employee.id}/subscription-usage`;
  await go(page, `#/team/${space.id}/employees/${employee.id}`);
  const card = page.getByRole('region', { name: '节点订阅配额', exact: true });
  await card.getByRole('heading', { name: 'Claude Code', exact: true }).waitFor({ timeout: 65_000 });
  await card.getByRole('heading', { name: 'Codex', exact: true }).waitFor();
  assert.equal(await page.getByRole('region', { name: '用量', exact: true }).count(), 1);
  const snapshot = await request('GET', path);
  assert.equal(snapshot.status, 'available');
  assert.ok((await card.textContent()).includes(snapshot.node_name));
  const relevantStatus = ['available', 'gateway', 'not_configured', 'no_data', 'stale', 'unavailable'];
  for (const engineUsage of Object.values(snapshot.engines)) {
    assert.ok(relevantStatus.includes(engineUsage.status));
    for (const window of engineUsage.windows ?? []) {
      assert.ok(window.used_percent >= 0 && window.used_percent <= 100);
    }
  }
  const expectedWindows = Object.values(snapshot.engines).reduce((count, engine) => count + (engine.windows?.length ?? 0), 0);
  assert.equal(await card.getByRole('progressbar').count(), expectedWindows);
  if (process.env.ACC_REPORT_PATH) {
    await card.screenshot({ path: join(dirname(process.env.ACC_REPORT_PATH), 'D-2352.png') });
  }
});

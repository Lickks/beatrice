// worktree：D-26 新建会话选 worktree → 建出独立 worktree 并显示分支；SSH 项目不提供这个选项。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  acc, app, closeMenus, deleteSession, detach, ensureFixtureProject, go, node, openNewDraftForProject, sendChatMessage,
} from './desktop.mjs';

let page;
let n;
let WS;
const created = [];
const GIT = 'export GIT_PAGER=cat;';

before(async () => {
  ({ page } = await app());
  n = await node();
  WS = await ensureFixtureProject(page);
  await n.shell(WS, `${GIT} [ -d .git ] || { git init -q -b main && git config user.email acc@example.com && git config user.name acc && git commit -q --allow-empty -m base; }`);
});

after(async () => {
  for (const id of created) await deleteSession(page, id).catch(() => {});
  await detach();
});

async function worktrees() {
  const out = await n.shell(WS, `${GIT} git worktree list --porcelain | sed -n 's/^worktree //p' | sed 's/^/WT=/'`);
  return [...out.matchAll(/^WT=(\S+)\s*$/gm)].map((m) => m[1]);
}

test(acc.case('D-26', '新建会话选 worktree：建出独立 worktree 并显示分支；SSH 项目不提供'), async () => {
  const before = await worktrees();
  await openNewDraftForProject(page, WS);
  const toggle = page.getByTestId('create-agent-shell').getByRole('button', { name: '启用 worktree 隔离' });
  await toggle.click();
  await page.getByTestId('create-agent-shell').getByRole('button', { name: '启用 worktree 隔离', pressed: true }).waitFor();
  await sendChatMessage(page, '只回复 OK。');
  await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash), null, { timeout: 60_000 });
  created.push(page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1]);

  let added = [];
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && added.length === 0) {
    added = (await worktrees()).filter((w) => !before.includes(w));
    if (added.length === 0) await page.waitForTimeout(1000);
  }
  assert.equal(added.length, 1, '应新建出一个 worktree');
  const wt = added[0];
  try {
    const branch = (await n.shell(WS, `${GIT} echo "BR=$(git -C '${wt}' rev-parse --abbrev-ref HEAD)"`)).match(/BR=(\S+)/g).pop().slice(3);
    await page.getByText(branch).first().waitFor({ timeout: 15_000 });
  } finally {
    await n.shell(WS, `${GIT} b=$(git -C '${wt}' rev-parse --abbrev-ref HEAD); git worktree remove --force '${wt}'; git branch -D "$b"`).catch(() => {});
  }

  // SSH 项目：草稿页上没有 worktree 开关（只打开草稿，不建会话）。
  await closeMenus(page);
  await go(page, '#/cc-agent/new');
  const sshRow = page.locator('[data-project-header="true"]').filter({ hasText: /^ssh-/ }).first();
  await sshRow.hover();
  await sshRow.getByRole('button', { name: '在此目录新建任务' }).first().dispatchEvent('click');
  await page.getByTestId('create-agent-shell').getByText(/ssh-|sshtest/).first().waitFor();
  assert.equal(await page.getByTestId('create-agent-shell').getByRole('button', { name: '启用 worktree 隔离' }).count(), 0,
    'SSH 项目的新建页不应提供 worktree 选项');
});

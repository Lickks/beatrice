// 清掉桌面侧栏里用例留下的 acc- 项目与会话（用例中途失败时 finally 可能没走完）。
// 流水线在桌面用例前后各跑一次；只动名字带 acc- 的东西。
import { FIXTURE_PROJECT, FIXTURE_SSH_PROJECT, app, detach, go, node, press, removeProject } from './desktop.mjs';

const ACC = /(^|-)acc-[a-z0-9-]+/;

const { page } = await app();
// 残留的模态框会把背景按钮标成 aria-hidden，先关掉。
for (let i = 0; i < 3; i += 1) await page.keyboard.press('Escape');
await go(page, '#/cc-agent/new');
await page.waitForTimeout(800);

const labels = await page.getByRole('button').evaluateAll((els) =>
  els.map((e) => (e.firstElementChild?.textContent ?? e.textContent ?? '').trim()));
const names = [...new Set(labels.filter((t) => /^\S+$/.test(t) && ACC.test(t) && t !== FIXTURE_PROJECT && t !== FIXTURE_SSH_PROJECT))];

const n = await node();
let removed = 0;
for (const name of names) {
  if (await removeProject(page, name).catch(() => false)) removed += 1;
  // Server 上工作区已不在的项目，界面删除只会报「删除项目失败」，删不掉。
  else console.log(`purge: 没能去掉项目 ${name}`);
}

// 名字带 acc- 的会话：右键删除。
for (let i = 0; i < 50; i += 1) {
  const row = page.getByRole('button').filter({ hasText: ACC }).filter({ hasText: /\d+\s*(秒|分钟|小时|天)/ }).first();
  if (!(await row.count())) break;
  await row.click({ button: 'right' });
  const del = page.getByRole('menuitem', { name: /^删除/ }).first();
  if (!(await del.waitFor({ state: 'visible', timeout: 1500 }).then(() => true, () => false))) {
    await page.keyboard.press('Escape');
    break;
  }
  await press(del);
  const dialog = page.getByRole('alertdialog');
  if (await dialog.waitFor({ state: 'visible', timeout: 1500 }).then(() => true, () => false)) {
    await press(dialog.getByRole('button', { name: /^(删除|确认)/ }).last());
    await dialog.waitFor({ state: 'hidden' }).catch(() => {});
  }
  removed += 1;
}

// Server 上残留的 acc- 工作区。
const list = await n.must('workspace_list');
for (const w of list.workspaces ?? list) {
  if (String(w.name).startsWith('acc-') && w.name !== FIXTURE_PROJECT) {
    await n.rpc('workspace_delete', { name: w.name, confirm_name: w.name });
    removed += 1;
  }
}

// 共用测试项目里用例留下的文件：文件树是虚拟列表，堆多了新建的行会排到可视区外。
if ((await n.rpc('fs_list', { workspace: FIXTURE_PROJECT, path: '' })).status === 200) {
  await n.shell(FIXTURE_PROJECT, 'rm -rf acc-dir-* acc-mention-* acc-probe acc-top.txt uploads/acc-*').catch(() => {});
  // 开了 worktree 的会话留下的 worktree 和分支、git 用例没走完留下的分支和改动。
  await n.shell(FIXTURE_PROJECT, 'export GIT_PAGER=cat; [ -d .git ] || exit 0; '
    + "git worktree list --porcelain | sed -n 's/^worktree //p' | tail -n +2 | xargs -r -n1 git worktree remove --force; "
    + 'git worktree prune; git switch -q -f main; '
    + "git branch --list 'beatrice/*' 'acc-br-*' | tr -d ' *+' | xargs -r git branch -D").catch(() => {});
}

console.log(`purge: removed ${removed}`);
await detach();
process.exit(0);

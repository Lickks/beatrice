// D-2277：创建菜单经真实 IPC 创建空白项目；无需启动模型。
import assert from 'node:assert/strict';
import {
  acc, accName, after, app, before, closeMenus, detach, go, node, press,
  quickChatEntry, removeProject, test, waitProjectInSidebar,
} from './desktop.mjs';

let page;
let n;
before(async () => {
  ({ page } = await app());
  n = await node();
});
after(async () => { await detach(); });

test(acc.case('D-2277', '新建空白项目：取消不落盘，创建后侧栏与新任务页可用，重名不打开旧项目'), async () => {
  const name = accName('blank');
  const openFromSidebar = async () => {
    await closeMenus(page);
    await press(page.locator('button[aria-label="新建项目"]').first());
    await press(page.getByRole('menuitem', { name: '新建空白项目', exact: true }));
    return page.getByRole('alertdialog');
  };
  const openFromPicker = async (scope) => {
    await scope.getByTestId('create-agent-mode-pill').click();
    const picker = page.getByRole('dialog').filter({
      has: page.getByRole('button', { name: '新建空白项目', exact: true }),
    });
    const actions = picker.getByRole('button', {
      name: /^(新建空白项目|打开文件夹|远程连接)$/,
    });
    await actions.last().waitFor();
    assert.deepEqual(await actions.allTextContents(), ['新建空白项目', '打开文件夹', '远程连接']);
    await actions.first().click();
    return page.getByRole('alertdialog');
  };
  const names = async () => (await n.must('workspace_list')).workspaces.map((w) => w.name);
  try {
    await go(page, '#/cc-agent/new');
    await press(quickChatEntry(page));
    const quickChat = page.getByTestId('solo-quick-chat-panel');
    let dialog = await openFromPicker(quickChat);
    await dialog.getByRole('textbox', { name: '项目名称', exact: true }).fill(name);
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    assert.ok(!(await names()).includes(name), '取消不应创建工作区');

    await press(quickChat.getByRole('button', { name: '最小化', exact: true }));
    const draft = page.getByTestId('create-agent-shell').filter({ visible: true });
    dialog = await openFromPicker(draft);
    await dialog.getByRole('textbox', { name: '项目名称', exact: true }).fill(name);
    await dialog.getByRole('button', { name: '创建项目', exact: true }).click();
    await dialog.waitFor({ state: 'hidden', timeout: 30_000 });
    assert.ok((await names()).includes(name), 'Server 上应存在新工作区');
    assert.deepEqual((await n.must('fs_list', { workspace: name, path: '' })).entries, [], '新工作区应为空');
    await waitProjectInSidebar(page, name);
    await draft.getByTestId('create-agent-mode-pill').getByText(name, { exact: true }).waitFor();

    dialog = await openFromSidebar();
    await dialog.getByRole('textbox', { name: '项目名称', exact: true }).fill(name);
    await dialog.getByRole('button', { name: '创建项目', exact: true }).click();
    await dialog.getByRole('alert').filter({ hasText: '已有同名项目' }).waitFor();
    assert.equal((await names()).filter((s) => s === name).length, 1);
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
  } finally {
    await closeMenus(page);
    const minimize = page.getByTestId('solo-quick-chat-panel').getByRole('button', { name: '最小化', exact: true });
    if (await minimize.isVisible()) await press(minimize);
    await go(page, '#/cc-agent/new');
    try {
      // 从客户端删除，侧栏和服务端的项目记录一起清理。
      await removeProject(page, name);
    } finally {
      // 即使项目还没出现在侧栏，也清掉这条用例的工作区。
      if ((await names()).includes(name)) await n.must('workspace_delete', { name, confirm_name: name });
    }
    await go(page, '#/');
  }
});

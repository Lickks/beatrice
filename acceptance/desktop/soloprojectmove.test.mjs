import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  WEEKLY, SSH_BASE, SSH_HOST, USER, USER_DATA, acc, accName, admin, after, app, chooseEngine, choosePermission, chooseTestModel,
  closeMenus, currentEngine, deleteSession, detach, ensureFixtureSshProject, go, node,
  openNewDraftForProject, pickOption, presetOpenDialog, press, sendChatMessage, sessionRow, sidebarProject, sshProjectRow,
  test, waitProjectInSidebar, waitSessionIdle, withSshUploadEnabled,
} from './desktop.mjs';

after(detach);

for (const engine of ['Claude Code', 'Codex']) {
  const destinations = ['AWB', 'SSH', '对话', ...(engine === 'Claude Code' ? ['新建项目'] : ['本机文件夹'])];
  for (const targetKind of destinations) {
    test(acc.case('D-2318', `${engine} 移动 Solo 会话到 ${targetKind} 并续聊`),
      { skip: !WEEKLY && '每周档' }, async () => {
        const { page } = await app();
        const api = await node();
        const origin = accName('move-source');
        const registersSsh = targetKind === 'SSH' && engine === 'Claude Code';
        const target = targetKind === 'SSH' && !registersSsh ? await ensureFixtureSshProject(page)
          : targetKind === '对话' ? 'default' : accName('move-target');
        const sshDir = `${SSH_BASE}/${target}`;
        const createsTarget = targetKind === '新建项目' || targetKind === '本机文件夹';
        const expected = targetKind === 'SSH' ? `ssh://${SSH_HOST}${sshDir}` : `awb://${target}`;
        const cwdName = targetKind === 'SSH'
          ? ('ssh-' + expected.slice('ssh://'.length).replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 48))
          : target;
        const marker = accName('move-history-secret');
        const created = [];
        let id;
        let originalEngine;
        let localFixture;
        let sshDirectoryCreated = false;
        try {
          if (registersSsh) {
            await withSshUploadEnabled(async () => {
              await api.must('ssh_fs_mkdir', { host: SSH_HOST, path: sshDir });
              sshDirectoryCreated = true;
            });
          }
          for (const project of targetKind === 'AWB' ? [origin, target] : [origin]) {
            await api.must('workspace_create', { name: project });
            created.push(project);
          }
          // The fixture API bypasses the desktop workspace-changed event.
          await go(page, '#/cc-agent/new');
          await page.reload({ waitUntil: 'domcontentloaded' });
          for (const project of created) await waitProjectInSidebar(page, project);
          await openNewDraftForProject(page, origin, { worktree: null });
          originalEngine = await currentEngine(page);
          await chooseEngine(page, engine === 'Claude Code' ? 'Claude' : engine);
          await chooseTestModel(page, engine === 'Claude Code' ? 'claude-code' : 'codex');
          await choosePermission(page, '完全访问');
          const attachmentName = 'move-source-file.txt';
          const attachmentText = `File from ${origin}`;
          localFixture = mkdtempSync(join(tmpdir(), 'acc-move-'));
          const attachmentPath = join(localFixture, attachmentName);
          writeFileSync(attachmentPath, attachmentText);
          const editor = page.locator('[contenteditable="true"]').first();
          await editor.click();
          await page.keyboard.press('Control+A');
          await page.keyboard.press('Delete');
          await editor.type('@');
          const [chooser] = await Promise.all([
            page.waitForEvent('filechooser'),
            page.getByText('添加文件、图片或视频…', { exact: true }).first().click(),
          ]);
          await chooser.setFiles(attachmentPath);
          await page.getByRole('button', { name: /move-source-file\.txt/ }).first().waitFor({ timeout: 30_000 });
          await sendChatMessage(page, `记住这次谈话的暗号 ${marker}。不要调用工具，只回复 MOVE_READY。`);
          await page.waitForFunction(() => /^#\/cc-agent\/[0-9a-f-]{36}(?:\?|$)/.test(location.hash));
          id = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
          const stream = page.locator('.msg-stream-items');
          await stream.getByText('MOVE_READY', { exact: true }).waitFor({ timeout: 90_000 });
          await waitSessionIdle(page, id);

          let originalBinding;
          if (targetKind === '对话') {
            const { sessions } = await admin('admin_operator_node_session_list', { name: USER });
            const bound = sessions.filter(session => session.title === id && session.workspace_name === origin);
            assert.equal(bound.length, 1, '找到唯一的测试会话服务端记录');
            originalBinding = bound[0].id;
            const serverSession = await api.must('session_get', { session_id: originalBinding });
            assert.ok(serverSession.resume_id, '服务端已记录原生续聊 ID');
            // Recreate the old Server row for this disposable fixture. Its native history
            // still lives under the original workspace, with only the resume column missing.
            await page.evaluate(sessionId => window.electronAPI.maker.closeSession(sessionId, { preserveWorkspace: true }), id);
            await page.evaluate(({ sessionId, nativeId }) => window.electronAPI.localDb.sessions.update(sessionId, {
              sdkSessionId: nativeId,
            }), { sessionId: id, nativeId: serverSession.resume_id });
            await api.must('session_set_resume', { session_id: originalBinding, resume_id: null });
            const proof = await api.must('session_move_find_binding', {
              desktop_id: id, source: origin, engine: serverSession.engine, resume_id: serverSession.resume_id,
            });
            assert.equal(proof.binding?.id, originalBinding);
          }

          const row = sessionRow(page, id).first();
          const openMoveMenu = async () => {
            await row.click({ button: 'right' });
            const move = page.getByRole('menuitem', { name: '移动任务', exact: true });
            await move.focus();
            await page.keyboard.press('ArrowRight');
            const current = page.getByRole('menuitem', { name: origin, exact: true });
            await current.waitFor();
            assert.equal(await current.isDisabled(), true, '当前项目不能再次选中');
            await current.getByText(`awb://${origin}`, { exact: true }).waitFor();
            const actions = page.getByRole('menuitem', { name: /^(新建空白项目|打开文件夹|远程连接)$/ });
            assert.deepEqual(await actions.allTextContents(), ['新建空白项目', '打开文件夹', '远程连接']);
          };
          if (engine === 'Codex' && (targetKind === 'AWB' || targetKind === 'SSH')) {
            await row.dragTo(targetKind === 'SSH' ? sshProjectRow(page, target) : sidebarProject(page, target));
          } else {
            await openMoveMenu();
            if (registersSsh) {
              await press(page.getByRole('menuitem', { name: '远程连接', exact: true }));
              const picker = page.getByRole('dialog', { name: /^添加为项目/ });
              await pickOption(picker.getByRole('combobox').first(), { value: SSH_HOST });
              const pathInput = picker.locator('input[placeholder^="/home/"]');
              // 主机首屏目录请求完成时会覆盖输入框，先等它实际填上解析后的路径。
              await page.waitForFunction(() => [...document.querySelectorAll('[role="dialog"] input')]
                .some(input => input.value.startsWith('/')));
              await pathInput.fill(sshDir);
              await picker.getByRole('button', { name: '转到', exact: true }).click();
              await picker.getByText('没有子目录', { exact: true }).waitFor();
              await picker.getByRole('button', { name: '添加为项目', exact: true }).click();
              await picker.waitFor({ state: 'hidden' });
            } else if (targetKind === '对话') {
              await page.getByRole('menuitem', { name: '移到对话', exact: true }).click();
            } else if (targetKind === '新建项目') {
              await page.getByRole('menuitem', { name: '新建空白项目', exact: true }).click();
              const dialog = page.getByRole('alertdialog');
              await dialog.getByRole('textbox', { name: '项目名称' }).fill(target);
              await dialog.getByRole('button', { name: '创建项目', exact: true }).click();
            } else if (targetKind === '本机文件夹') {
              const folder = join(localFixture, target);
              mkdirSync(folder);
              writeFileSync(join(folder, 'imported.txt'), 'Selected from the move menu');
              presetOpenDialog([folder]);
              await press(page.getByRole('menuitem', { name: '打开文件夹', exact: true }));
              await page.getByText('已移动到项目', { exact: true }).first().waitFor({ timeout: 60_000 });
            } else {
              await page.getByRole('menuitem', { name: target, exact: true }).last().click();
            }
          }

          let actual;
          const moveDeadline = Date.now() + 45_000;
          do {
            actual = await page.evaluate(async sessionId => {
              const response = await window.electronAPI.localDb.sessions.get(sessionId);
              return (response?.data ?? response)?.workingDir;
            }, id);
            if (actual === expected) break;
            await delay(250);
          } while (Date.now() < moveDeadline);
          assert.equal(actual, expected, '等待会话移动提交后再核对旧历史');
          assert.ok(page.url().includes(`/cc-agent/${id}`), '移动后仍在同一会话');
          if (originalBinding) {
            const serverSession = await api.must('session_get', { session_id: originalBinding });
            assert.equal(serverSession.workspace_name, 'default', '移动沿用核对得到的原服务端会话');
            assert.ok(serverSession.resume_id, '移动恢复了原生续聊绑定');
          }
          if (targetKind === '本机文件夹') {
            const file = await api.must('fs_read', { workspace: target, path: 'imported.txt' });
            assert.equal(file.content, 'Selected from the move menu');
          }

          await go(page, '#/cc-agent/new');
          await go(page, `#/cc-agent/${id}`);
          await stream.getByText('MOVE_READY', { exact: true }).waitFor();
          await stream.getByRole('button', { name: /move-source-file\.txt/ }).first().click();
          await page.getByText(attachmentText, { exact: true }).first().waitFor();
          await closeMenus(page);
          await sendChatMessage(page, '运行 pwd。用一行回复：上轮记住的暗号，然后一个空格，最后跟 pwd 输出路径的最后一级目录名。');
          await stream.getByText(`${marker} ${cwdName}`, { exact: true }).waitFor({ timeout: 120_000 });
          await waitSessionIdle(page, id);
          if (process.env.ACC_REPORT_PATH) {
            await page.screenshot({
              path: join(dirname(process.env.ACC_REPORT_PATH), `D-2318-${engine.replaceAll(' ', '-')}-${targetKind}.png`),
            });
          }
        } catch (error) {
          console.error(`D-2318 ${engine} → ${targetKind}:`, error);
          throw error;
        } finally {
          if (targetKind === '本机文件夹') rmSync(join(USER_DATA, 'acc-dialog-response.json'), { force: true });
          if (localFixture) rmSync(localFixture, { recursive: true, force: true });
          await closeMenus(page);
          if (id) await deleteSession(page, id);
          if (sshDirectoryCreated) {
            const { hosts } = await api.must('ssh_host_list');
            if (hosts.find(host => host.id === SSH_HOST)?.projects.some(project => project.dir === sshDir)) {
              await api.must('ssh_project_remove', { host: SSH_HOST, dir: sshDir });
            }
            await withSshUploadEnabled(() => api.must('ssh_fs_delete', { host: SSH_HOST, path: sshDir }));
          }
          if (createsTarget || registersSsh) {
            const list = await api.must('workspace_list');
            const workspaceName = registersSsh ? cwdName : target;
            if ((list.workspaces ?? list).some(workspace => workspace.name === workspaceName)) created.push(workspaceName);
          }
          for (const project of created.reverse()) {
            await api.must('workspace_delete', { name: project, confirm_name: project });
          }
          await go(page, '#/cc-agent/new');
          if (created.length) {
            // The fixture API also bypasses the desktop event on deletion.
            await page.reload({ waitUntil: 'domcontentloaded' });
            await page.getByTestId('create-agent-shell').waitFor();
            if (registersSsh) await sshProjectRow(page, target).waitFor({ state: 'hidden' });
            for (const project of created) {
              await sidebarProject(page, project).waitFor({ state: 'hidden' });
            }
          }
          if (originalEngine) await chooseEngine(page, originalEngine);
        }
      });
  }
}

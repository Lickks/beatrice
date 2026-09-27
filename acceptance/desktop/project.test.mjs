// 项目：D-03（本机文件夹）、D-04/D-05（SSH 项目）。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  acc, accName, app, detach, ensureLoggedIn, go, node, press, withSshUploadEnabled,
} from './desktop.mjs';

after(detach);

const SSH_HOST = 'sshwalk-target';
const SSH_BASE = '/home/sshtest';

test(acc.case('D-03', '选本机文件夹上传成工作区，项目出现，文件树里看得到原文件'), { skip: true }, async () => {
  // 选择本机文件夹走 window.electronAPI.showOpenDirectoryDialog() 打开的是 Windows 原生
  // 文件选择框，不在 Chromium 渲染进程里，Playwright 的 connectOverCDP 够不到；驱动它要么
  // 调 IPC 直接喂结果（等于绕过界面操作，黑盒规则不允许），要么用电脑操作工具去点真实的
  // 系统对话框（会真的抢用户的鼠标键盘，且这条流水线要能无人值守重跑，不能依赖屏幕上有人
  // 看着）。本次跳过，未真跑；D-04 已经用 SSH 项目的等价创建路径验过「新建远程项目 → 出现
  // → 文件树列出远端文件」这条主线。
});

/** 走「+ → 远程连接」新建一个指向 remoteDir 的 SSH 项目：选中主机后弹窗直接落在目录浏览态，
 * 路径框预填主机家目录，改成 remoteDir 再点「添加为项目」。 */
async function addSshProject(page, remoteDir) {
  await go(page, '#/');
  await go(page, '#/cc-agent/new');
  await page.waitForTimeout(400);
  // getByRole 算这个按钮的可访问名偶尔跟侧栏重渲染撞在一起解析不出来；aria-label 属性
  // 选择器不用等无障碍树，稳得多。
  await press(page.locator('button[aria-label="新建项目"]').first());
  await press(page.getByText('远程连接', { exact: true }));
  await page.getByText('选择一台已连接的远程主机或被控设备', { exact: false }).first()
    .waitFor({ state: 'visible', timeout: 10_000 });
  await page.locator('select').first().selectOption(SSH_HOST);
  await page.waitForTimeout(400);
  const pathInput = page.locator('input[placeholder^="/home/"]').last();
  await pathInput.fill(remoteDir);
  await press(page.getByText('添加为项目', { exact: true }).last());
  await page.waitForTimeout(1500);
}

test(acc.case('D-04', '新建 SSH 项目：项目出现，文件树列出远端文件'), async () => {
  const { page } = await app();
  const dirName = accName('sshproj');
  const remoteDir = `${SSH_BASE}/${dirName}`;
  const seedFile = 'seed.txt';
  try {
    const n = await node();
    // fs_write 对已存在/不存在的目录都会直接落盘，不受 upload_ssh_enabled 门控（那个开关只挡
    // mkdir/rename/delete），先把目录和一个种子文件铺好，UI 侧就不用再撞「创建远端目录」确认框。
    await n.must('ssh_fs_write', { host: SSH_HOST, path: `${remoteDir}/${seedFile}`, content: 'acc seed\n' });

    await addSshProject(page, remoteDir);
    // 添加成功后弹窗关闭并直接把这个项目开成当前草稿；项目出现在侧栏可以从草稿区顶部的
    // 项目名标签上直接确认，不用再重新扫一遍侧栏列表。
    await page.getByText(dirName, { exact: false }).first().waitFor({ state: 'visible', timeout: 10_000 });

    // 打开文件浏览器，文件树里能看到远端文件。
    await press(page.getByText('打开文件', { exact: true }));
    await page.waitForTimeout(700);
    await page.getByText(seedFile, { exact: true }).first().waitFor({ state: 'visible', timeout: 10_000 });
  } finally {
    const n = await node();
    await n.rpc('ssh_fs_delete', { host: SSH_HOST, path: `${remoteDir}/${seedFile}` });
    await withSshUploadEnabled(() => n.rpc('ssh_fs_delete', { host: SSH_HOST, path: remoteDir }));
    await ensureLoggedIn(page);
  }
});

test(acc.case('D-05', '右键删除 SSH 项目，项目消失'), async () => {
  const { page } = await app();
  const dirName = accName('sshdel');
  const remoteDir = `${SSH_BASE}/${dirName}`;
  try {
    const n = await node();
    await n.must('ssh_fs_write', { host: SSH_HOST, path: `${remoteDir}/seed.txt`, content: 'acc seed\n' });

    await addSshProject(page, remoteDir);
    await page.getByText(dirName, { exact: false }).first().waitFor({ state: 'visible', timeout: 10_000 });

    // 回到侧栏项目列表右键这个项目，选「移除项目」。
    await go(page, '#/');
    await go(page, '#/cc-agent/new');
    await page.waitForTimeout(400);
    const projectRow = page.getByText(dirName, { exact: false }).first();
    await projectRow.waitFor({ state: 'visible', timeout: 10_000 });
    await projectRow.click({ button: 'right' });
    await press(page.getByText('移除项目', { exact: true }));
    await press(page.getByRole('button', { name: '移除' }));
    await page.waitForTimeout(800);

    await go(page, '#/');
    await go(page, '#/cc-agent/new');
    await page.waitForTimeout(400);
    assert.equal(await page.getByText(dirName, { exact: false }).count(), 0, '移除后项目应从侧栏消失');
  } finally {
    const n = await node();
    await n.rpc('ssh_fs_delete', { host: SSH_HOST, path: `${remoteDir}/seed.txt` });
    await withSshUploadEnabled(() => n.rpc('ssh_fs_delete', { host: SSH_HOST, path: remoteDir }));
    await ensureLoggedIn(page);
  }
});

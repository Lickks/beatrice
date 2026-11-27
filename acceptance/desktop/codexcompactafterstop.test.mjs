import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import {
  WEEKLY, acc, accName, after, app, chooseEngine, choosePermission, currentEngine, deleteSession, detach,
  ensureFixtureProject, ensureFixtureSshProject, openNewDraftForProject, sendChatMessage, test,
  waitSessionIdle,
} from './desktop.mjs';

after(detach);

for (const kind of ['AWB', 'SSH']) {
  test(acc.case('D-2313', `Codex 中止后手动压缩（${kind} 项目）`), { skip: !WEEKLY && '每周档' }, async () => {
    const { page } = await app();
    const project = kind === 'AWB' ? await ensureFixtureProject(page) : await ensureFixtureSshProject(page);
    await openNewDraftForProject(page, project, kind === 'AWB' ? {} : { worktree: null });
    const originalEngine = await currentEngine(page);
    let sessionId;
    try {
      await chooseEngine(page, 'Codex');
      await choosePermission(page, '完全访问');
      await sendChatMessage(page, `${accName('compact-after-stop')}：先在前台运行一次 sleep 60，等命令结束后才回复。`);
      await page.waitForFunction(() => /#\/cc-agent\/[0-9a-f-]{36}/.test(location.hash));
      sessionId = page.url().match(/cc-agent\/([0-9a-f-]{36})/)[1];
      const stream = page.locator('.msg-stream-items');
      const oldWorking = stream.getByText('正在工作…', { exact: true });
      await oldWorking.waitFor({ timeout: 90_000 });
      await stream.locator('[data-live-work-activity="tool"]').first().waitFor({ timeout: 60_000 });
      await page.getByRole('button', { name: '停止生成', exact: true }).click();
      await waitSessionIdle(page, sessionId);
      await oldWorking.waitFor({ state: 'hidden' });

      if (kind === 'AWB') {
        await page.getByRole('button', { name: /点击压缩上下文/ }).click();
        await page.getByRole('alertdialog', { name: '压缩上下文？' })
          .getByRole('button', { name: '压缩', exact: true }).click();
      } else {
        await sendChatMessage(page, '/compact');
      }
      await page.getByText(/^(正在压缩上下文…|Compacting context…)$/).first().waitFor({ timeout: 60_000 });
      assert.equal(await oldWorking.count(), 0, '手动压缩期间中止轮次的工作条不应重新运行');
      if (process.env.ACC_REPORT_PATH) {
        await page.screenshot({ path: join(dirname(process.env.ACC_REPORT_PATH), `D-2313-${kind}-compacting.png`) });
      }
      await stream.getByRole('separator', { name: '对话已压缩' }).filter({ hasText: '手动压缩' })
        .waitFor({ timeout: 120_000 });
      await waitSessionIdle(page, sessionId);
      await sendChatMessage(page, '请只回复 COMPACT_AFTER_STOP_OK，不要调用工具。');
      await stream.getByText('COMPACT_AFTER_STOP_OK', { exact: true }).waitFor({ timeout: 90_000 });
      await waitSessionIdle(page, sessionId);
    } finally {
      if (sessionId) await deleteSession(page, sessionId);
      await openNewDraftForProject(page, project, kind === 'AWB' ? {} : { worktree: null });
      if (originalEngine) await chooseEngine(page, originalEngine);
    }
  });
}

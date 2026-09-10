/**
 * 降级应用器 —— 锁的是「拿到新目录后,本地存过的失效模型确实被改掉」。
 *
 * 子agent 走真实 store(写 <userData> 文件)太依赖环境,这里 mock 掉模块边界,只验证
 * 判定 → 落盘 → 广播这条链的语义:该清的清、该换的换、目录为空时一律不动。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const subagentSettings: Record<string, string | null> = {
  claudeCode: null,
  codex: null,
};
const writtenPatches: Array<Record<string, unknown>> = [];

vi.mock('../../maker-host/subagent-model-settings-store.js', () => ({
  readSubagentModelSettings: () => ({ ...subagentSettings }),
  writeSubagentModelSettingsPatch: (patch: Record<string, unknown>) => {
    writtenPatches.push(patch);
    for (const [key, value] of Object.entries(patch)) {
      if (typeof value === 'string' || value === null) {
        (subagentSettings as Record<string, unknown>)[key] = value;
      }
    }
  },
}));

const scheduleRows: Array<{ id: string; agentKind: string; model?: string }> = [];
const scheduleUpdates: Array<{ id: string; model: unknown }> = [];

vi.mock('../../scheduler-host/index.js', () => ({
  getScheduleStorageIfInitialized: () => ({
    list: async () => scheduleRows,
    update: async (id: string, patch: { model?: unknown }) => {
      scheduleUpdates.push({ id, model: patch.model });
    },
  }),
}));

vi.mock('../../maker-ipc/schedule.js', () => ({
  broadcastSchedulerChanged: () => undefined,
}));

const broadcasts: Array<{ channel: string; payload: unknown }> = [];
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [
      { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (channel: string, payload: unknown) => broadcasts.push({ channel, payload }) } },
    ],
  },
}));

import { applyModelChoiceReconcile } from '../applyModelChoiceReconcile.js';
import { recordAwbModelCatalog, resetAwbModelCatalogSnapshot } from '../modelCatalogSnapshot.js';

const CATALOG = { models: [{ id: 'grok-4.6' }, { id: 'gpt-5.5' }] };

beforeEach(() => {
  resetAwbModelCatalogSnapshot();
  writtenPatches.length = 0;
  scheduleUpdates.length = 0;
  scheduleRows.length = 0;
  broadcasts.length = 0;
  subagentSettings.claudeCode = null;
  subagentSettings.codex = null;
});

describe('applyModelChoiceReconcile', () => {
  it('clears a subagent model that has left the catalog and notifies', async () => {
    recordAwbModelCatalog(CATALOG, 'claude-code');
    subagentSettings.claudeCode = 'claude-opus-5';

    const changed = await applyModelChoiceReconcile('claude-code');

    expect(changed).toBe(1);
    expect(subagentSettings.claudeCode).toBeNull();
    // 模型没了,绑定的 providerId 必须一起清 —— 否则留下「有来源无模型」的孤儿键。
    expect(writtenPatches[0]).toMatchObject({ claudeCode: null, claudeCodeProviderId: null });
    expect(broadcasts[0]?.payload).toMatchObject({
      engine: 'claude-code',
      scope: 'subagent',
      from: 'claude-opus-5',
      to: null,
    });
  });

  it('leaves a subagent model that is still in the catalog alone', async () => {
    recordAwbModelCatalog(CATALOG, 'claude-code');
    subagentSettings.claudeCode = 'gpt-5.5';

    expect(await applyModelChoiceReconcile('claude-code')).toBe(0);
    expect(writtenPatches).toHaveLength(0);
  });

  it('downgrades a schedule to the first catalog entry and notifies', async () => {
    recordAwbModelCatalog(CATALOG, 'codex');
    scheduleRows.push({ id: 's1', agentKind: 'codex', model: 'gpt-4-gone' });

    const changed = await applyModelChoiceReconcile('codex');

    expect(changed).toBe(1);
    expect(scheduleUpdates).toEqual([{ id: 's1', model: 'grok-4.6' }]);
    expect(broadcasts[0]?.payload).toMatchObject({
      engine: 'codex',
      scope: 'schedule',
      from: 'gpt-4-gone',
      to: 'grok-4.6',
      scheduleId: 's1',
    });
  });

  it('ignores schedules belonging to the other engine', async () => {
    recordAwbModelCatalog(CATALOG, 'codex');
    scheduleRows.push({ id: 'cc-1', agentKind: 'claude-code', model: 'gpt-4-gone' });

    expect(await applyModelChoiceReconcile('codex')).toBe(0);
    expect(scheduleUpdates).toHaveLength(0);
  });

  it('does nothing when the catalog is unknown for that agent', async () => {
    // 冷启动 / 该 agent 还没读过目录 —— 不能凭「不知道」去清用户配置。
    subagentSettings.claudeCode = 'claude-opus-5';
    scheduleRows.push({ id: 's1', agentKind: 'claude-code', model: 'gpt-4-gone' });

    expect(await applyModelChoiceReconcile('claude-code')).toBe(0);
    expect(subagentSettings.claudeCode).toBe('claude-opus-5');
    expect(scheduleUpdates).toHaveLength(0);
  });

  it('ignores pi (server catalog does not drive it)', async () => {
    expect(await applyModelChoiceReconcile('pi')).toBe(0);
  });
});

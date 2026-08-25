/**
 * awbProjectDelete —— 删除 AWB 项目（Server 工作区）。
 *
 * 一次删除包含两侧：
 *   1. Server：`awb:workspace-delete` 删掉工作区目录和账本行（不可恢复）。
 *   2. 本地：把绑定该工作区的会话软删（status='deleted'），否则侧栏会留下一堆
 *      指向已消失工作区的只读会话。
 *
 * Server 侧删除成功后本地清理即使失败也不回滚 —— 工作区已经没了，本地残留的
 * 会话行按「工作区不存在」走只读路径，不会误写。
 */

import { AWB_REMOTE_HOST_ID } from '../../shared/awbProfile';
import type { Session } from '@/lib/ccAgent.types';
import { createLogger } from '@/lib/logger';
import { discardDraft as discardComposerDraft } from '@/lib/composerDraftStore';
import { makerChatStore } from '@/lib/makerChatStore';
import * as sessionService from '@/lib/sessionService';
import { sessionsStore } from '@/lib/sessionsStore';
import { cleanupSessionLayoutPrefs } from '@/lib/sessionLayoutPrefs';

const log = createLogger('awbProjectDelete');

/** 兜底工作区：Server 也拒绝删，UI 直接不给入口。 */
export const AWB_PROTECTED_WORKSPACE_NAMES: readonly string[] = ['default'];

/** `awb://foo` / `awb://foo/bar` → `foo`；非 AWB 路径返回空串。 */
export function awbWorkspaceNameFromWorkingDir(workingDir: string | null | undefined): string {
  const raw = (workingDir ?? '').trim();
  if (!raw.startsWith('awb://')) return '';
  return raw.slice('awb://'.length).replace(/^\/+/, '').split(/[/\\]/)[0] || '';
}

/** 该工作区是否允许用户删除（`default` 不可删）。 */
export function isAwbWorkspaceDeletable(name: string | null | undefined): boolean {
  const trimmed = (name ?? '').trim();
  if (!trimmed) return false;
  return !AWB_PROTECTED_WORKSPACE_NAMES.includes(trimmed);
}

/**
 * IPC 窗口（即使 includePinned）仍可能漏掉侧栏内存里的行：置顶后尚未重拉、
 * 或只存在于某个 filter 桶。按 id 合并，避免重复软删。
 */
function mergeListedWithStore(listed: readonly Session[]): Session[] {
  const byId = new Map<string, Session>();
  for (const session of listed) byId.set(session.id, session);
  for (const filter of ['all', 'active', 'archived'] as const) {
    const cached = sessionsStore.getByFilter(filter);
    if (!cached) continue;
    for (const session of cached) {
      if (!byId.has(session.id)) byId.set(session.id, session);
    }
  }
  return [...byId.values()];
}

/** 属于该工作区的会话（含归档，不含已删）。 */
export function selectAwbWorkspaceSessions(
  sessions: readonly Session[],
  workspaceName: string,
): Session[] {
  const target = workspaceName.trim();
  if (!target) return [];
  return sessions.filter(
    (s) =>
      s.status !== 'deleted' &&
      s.remoteHostId === AWB_REMOTE_HOST_ID &&
      awbWorkspaceNameFromWorkingDir(s.workingDir) === target,
  );
}

export interface DeleteAwbProjectResult {
  /** 本地被软删的会话 id —— 调用方据此决定是否要跳离当前页面。 */
  removedSessionIds: string[];
}

/**
 * 删除一个 AWB 项目。调用方负责二次确认与「运行中会话」拦截。
 *
 * @throws Server 删除失败时抛出，本地会话保持原样。
 */
export async function deleteAwbProject(workspaceName: string): Promise<DeleteAwbProjectResult> {
  const name = workspaceName.trim();
  if (!name) throw new Error('workspace name required');
  if (!isAwbWorkspaceDeletable(name)) throw new Error(`workspace ${name} cannot be deleted`);

  const api = window.electronAPI?.awb;
  if (!api?.workspaceDelete) throw new Error('AWB bridge unavailable');

  // 先把要清理的会话取好：Server 删完后再查也行，但本地库与 Server 无关，
  // 提前取可以让删除失败时完全不动本地状态。
  // 列表失败必须中止 —— 否则 pinned / 窗口外 / IPC 失败的会话会留在侧栏。
  const listed = await sessionService.list(1000, 'all', { includePinned: true });
  const doomed = selectAwbWorkspaceSessions(mergeListedWithStore(listed), name);

  await api.workspaceDelete({ name, confirmName: name });

  const removedSessionIds: string[] = [];
  for (const session of doomed) {
    try {
      makerChatStore.closeSessionQuery(session.id);
      await sessionService.patchMeta(session.id, { status: 'deleted' });
      sessionsStore.patchLocal(session.id, { status: 'deleted' });
      makerChatStore.purgeSession(session.id);
      discardComposerDraft(session.id);
      cleanupSessionLayoutPrefs(session.id);
      removedSessionIds.push(session.id);
    } catch (err) {
      log.warn('local session cleanup after workspace delete failed', {
        sessionId: session.id,
        err,
      });
    }
  }

  return { removedSessionIds };
}

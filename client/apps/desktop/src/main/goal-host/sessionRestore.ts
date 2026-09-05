import type { Session, SessionMeta } from '@cindy/maker-core';

import { claudeResumeSessionId, isAwbBackedSession } from '../../shared/awbProfile.js';
import { dbToMakerAgentKind } from '../../shared/agentKindConversion.js';
import { defaultModelFor } from '../scheduler-host/model-defaults.js';
import { getSessionRowSnapshot } from '../localDb/ipc/sessions.js';
import { markOrcaMcpHydratedIfNeeded } from '../maker-ipc/orcaMcpHydrationCache.js';
import { preparePersistedOrcaSessionStart } from '../maker-ipc/orcaSessionStartOptions.js';
import type { MakerSessionCreateOpts } from '../maker-ipc/sessionRequest.js';
import { wireSessionToIpc } from '../maker-ipc/register.js';
import { hydrateSessionProvider } from '../maker-host/session-provider-store.js';
import type { SessionLike } from './types.js';

interface GoalSessionRestoreMaker {
  getSession(sessionId: string): SessionLike | undefined;
  getSessionMeta(sessionId: string): Promise<SessionMeta | null>;
  createSession(opts: MakerSessionCreateOpts): Promise<Session>;
}

interface GoalSessionRow {
  providerId: string | null;
  remoteHostId?: string | null;
  workingDir?: string | null;
  model?: string | null;
  /** DB 形态('cc' | 'codex' | 'pi' 等,见 agentKindConversion) —— meta 缺失时按会话
   *  实际引擎恢复,不能假定 claude-code。 */
  agentKind?: string | null;
}

/** Injectable seams keep the dormant-session restore ordering deterministic in tests. */
export interface RestoreGoalSessionDeps {
  maker: GoalSessionRestoreMaker;
  warn(message: string, meta: Record<string, unknown>): void;
  getSessionRow?: (sessionId: string) => Promise<GoalSessionRow | null>;
  hydrateProvider?: (sessionId: string, providerId: string | null) => void;
  prepareOrcaStart?: (sessionId: string, opts: MakerSessionCreateOpts) => Promise<boolean>;
  markOrcaHydrated?: (sessionId: string, opts: MakerSessionCreateOpts) => void;
  wireSession?: (session: Session) => void;
}

function isAwbProviderId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.trim() === 'awb-server';
}

/**
 * Resume a dormant Goal session with the same persisted Orca context as SEND.
 * AWB uses the live maker Session (remoteCcQueryFactory → cc-mgr), same as chat.
 */
export async function restoreSessionForGoal(
  sessionId: string,
  deps: RestoreGoalSessionDeps,
): Promise<SessionLike | undefined> {
  const live = deps.maker.getSession(sessionId);
  if (live) return live;

  const meta = await deps.maker.getSessionMeta(sessionId).catch(() => null);
  if (!meta) {
    // DB may still have the row when maker meta is empty (AWB product sessions).
    const row = await (deps.getSessionRow ?? getSessionRowSnapshot)(sessionId).catch(() => null);
    const remoteHostId = row?.remoteHostId ?? null;
    const providerId = row?.providerId ?? null;
    // `ssh://host/dir` 项目也跑在 Server 上, resume 标识同样存在 Server 侧 ——
    // 漏掉它, 目标模式恢复出来的是空会话, 之前聊的全丢。
    if (isAwbBackedSession(row?.workingDir, remoteHostId) || isAwbProviderId(providerId)) {
      try {
        const { resolveAwbClaudeResumeId } = await import('../awb/chatTransport.js');
        const workingDir = row?.workingDir ?? 'awb://default';
        // meta 缺失时引擎只能从会话行取;行里没有(防御)才落 claude-code —— 硬编码
        // 会把 Codex 目标错存成 claude-code,后续 getAccountLimit 之类按 agentKind
        // 读账号配额的逻辑全部读错(同类问题 controller.ts ensureSession 已踩过)。
        const agentKind = dbToMakerAgentKind(row?.agentKind);
        const opts: MakerSessionCreateOpts = {
          id: sessionId,
          agentKind,
          workingDir,
          // ssh:// 项目的工作区解析靠 (workingDir, remoteHostId) 这一对, 不能压成 'awb'。
          remoteHostId: remoteHostId ?? 'awb',
          providerId: providerId ?? 'awb-server',
          // meta 缺失时模型只能从会话行取;行里没有就按引擎用 Server 的建库默认。
          model: row?.model?.trim() || defaultModelFor(agentKind),
          resumeSessionId: await resolveAwbClaudeResumeId(sessionId, workingDir, null),
        };
        const session = await deps.maker.createSession(opts);
        (deps.wireSession ?? wireSessionToIpc)(session);
        return session;
      } catch (err) {
        deps.warn('[goal-host] ensureSession AWB createSession failed', {
          sessionId,
          error: String(err),
        });
        return undefined;
      }
    }
    deps.warn('[goal-host] cannot resume session (no meta)', { sessionId });
    return undefined;
  }

  try {
    const row = await (deps.getSessionRow ?? getSessionRowSnapshot)(sessionId);
    let resumeSessionId = claudeResumeSessionId(meta.sdkSessionId);
    const awbBacked = isAwbBackedSession(meta.workDir, meta.remoteHostId);
    if (!resumeSessionId && awbBacked) {
      const { resolveAwbClaudeResumeId } = await import('../awb/chatTransport.js');
      resumeSessionId = await resolveAwbClaudeResumeId(
        sessionId,
        meta.workDir,
        meta.sdkSessionId,
      );
    }
    const opts: MakerSessionCreateOpts = {
      id: sessionId,
      agentKind: meta.agentKind,
      workingDir: meta.workDir,
      model: meta.model,
      effort: meta.effort,
      permissionMode: meta.permissionMode,
      fastMode: meta.fastMode,
      resumeSessionId,
      remoteHostId: meta.remoteHostId,
      // A persisted null explicitly selects the Beatrice default route for Pi;
      // only a missing row has no route value to pass through. Do not use
      // `row?.providerId ?? x` — that collapses intentional null into x.
      providerId: row
        ? (row.providerId ?? (awbBacked ? 'awb-server' : row.providerId))
        : awbBacked
          ? 'awb-server'
          : undefined,
    };

    await (deps.prepareOrcaStart ?? preparePersistedOrcaSessionStart)(sessionId, opts);
    (deps.hydrateProvider ?? hydrateSessionProvider)(sessionId, row?.providerId ?? null);

    const session = await deps.maker.createSession(opts);
    (deps.markOrcaHydrated ?? markOrcaMcpHydratedIfNeeded)(session.id, opts);
    (deps.wireSession ?? wireSessionToIpc)(session);
    return session;
  } catch (err) {
    deps.warn('[goal-host] ensureSession createSession failed', {
      sessionId,
      error: String(err),
    });
    return undefined;
  }
}

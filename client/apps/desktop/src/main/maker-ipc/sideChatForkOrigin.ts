/**
 * 辅助对话首启时的"从宿主任务分叉"决策。
 *
 * 辅助对话要能接着主任务往下聊,靠的是让跑在 Server / 本机的 agent 从主任务的转录
 * 分叉出一条新的 —— 桌面不搬运任何对话内容,分叉发生在 agent 那一侧。
 *
 * 这里只负责"要不要分叉、从哪条转录分叉、截到哪";真正的分叉原语两个引擎不同:
 *   - Claude:maker-core 的 claude-code agent 消费 forkFromSdkSessionId + resumeSessionAt
 *     (按 message uuid 截断,SDK forkSession 完成);
 *   - Codex:maker-core 的 codex agent 消费 forkFromSdkSessionId + forkTailTurnsToDrop
 *     (协议无 message uuid,agent 侧按原生 turn 边界 thread/fork 宿主线程)。
 *
 * 两边共享同一条不变量:**要么真分叉、要么不动**。一旦 resume 了宿主却没成功 fork,
 * 辅助对话的消息会写进主任务转录 —— 不可逆。
 *
 * 另一条不变量:**两边引擎必须相同**。宿主的转录标识是它自己引擎的 id(Claude 是
 * resume uuid,Codex 是 threadId),换引擎后拿它去做另一种引擎的分叉原语必失败 ——
 * 辅助对话切成 Codex 后发第一条消息,Claude uuid 会被当成 threadId 交给 `thread/fork`,
 * 节点上没有这条 rollout,整条会话卡在 `no rollout found`(2026-11-02 实报)。
 */

import { normalizeDbAgentKind } from '../../shared/agentKindConversion.js';

/**
 * 引擎比对口径:统一落到 DB 形态('cc' | 'codex' | 'pi')。
 * 缺省成 'cc' 与 sessions 表 default 一致 —— 老会话行没有 agent_kind 时就是 Claude。
 */
function normalizeEngine(kind: string | null | undefined): 'cc' | 'codex' | 'pi' {
  return normalizeDbAgentKind(kind);
}

/** createOpts 里本模块会碰的字段。结构型别,不绑具体 CreateOpts 定义。 */
export interface SideChatForkTarget {
  vendorOptions?: Record<string, unknown> | undefined;
  /**
   * 本会话**自己的**转录 id,调用方已按 DB 行校正好:本机会话取本地 sdk_session_id,
   * AWB / SSH 项目会话回 Server 取 resume_id。有值 = 分叉早已完成。
   */
  resumeSessionId?: string | undefined;
}

/** reconcile 时读到的会话行(只取本决策要用的列)。 */
export interface SideChatForkRow {
  source?: string | null;
  parentSessionId?: string | null;
  /**
   * 本会话自己的引擎。'codex' 走 tail-turn 分叉,其余(含缺省)走 Claude 的 uuid
   * 锚点分叉。缺省成 Claude 是为了向后兼容既有调用点与测试(历史上只有 Claude 走
   * 这条)。它决定分叉原语,也必须与宿主引擎一致 —— 见 applySideChatForkOrigin。
   */
  agentKind?: string | null;
  /** 在宿主会话的哪条消息处分叉(messages.client_id)。空 = 从最新处。 */
  forkedAtMessageId?: string | null;
}

/** 宿主会话的一条消息,只取定位分叉锚点要用的部分。按时间正序传入。 */
export interface HostTranscriptMessage {
  clientId: string;
  role: string;
  /** SDK 转录里的 uuid(agentMeta.uuid)。缺失 = 这条消息在转录里没有锚点。 */
  uuid?: string | null;
}

/**
 * 把"在哪条消息上分叉"换算成转录里的锚点 uuid。
 *
 * 边界跟上游按 role 分的口径一致:
 *   - 在**提问**上分叉 → 锚点是这条提问**之前**最后一条 AI 回复(上下文不含该提问)
 *   - 在**回复**上分叉 → 锚点就是它自己(上下文含这一轮)
 *
 * 找不到锚点(目标之前没有回复、或那条回复没进转录)时返回 undefined —— 调用方
 * 退回"从最新处分叉",而不是报错:按钮点了总得有反应。
 */
export function resolveForkAnchorUuid(
  messages: readonly HostTranscriptMessage[],
  forkAtMessageClientId: string,
): string | undefined {
  const index = messages.findIndex((m) => m.clientId === forkAtMessageClientId);
  if (index < 0) return undefined;
  const target = messages[index];
  if (target.role === 'assistant') return target.uuid || undefined;
  for (let i = index - 1; i >= 0; i--) {
    const candidate = messages[i];
    if (candidate.role === 'assistant' && candidate.uuid) return candidate.uuid;
  }
  return undefined;
}

/**
 * 该不该让这次 spawn 从宿主任务分叉。
 *
 * 三个条件缺一不可:
 *   - 是辅助对话,或显式带了分叉点的普通任务(消息旁分叉按钮在 AWB / SSH 会话上
 *     建出的新任务;不带分叉点的普通任务不该继承别人的上下文)
 *   - 挂在某条宿主任务上
 *   - **自己还没有转录**。有了就说明首轮已经跑过、分叉早已完成,再分叉一次会把
 *     自己聊出来的内容整段丢掉,带着宿主锚点续接自己的转录则直接报
 *     `No message found with message.uuid`。
 *
 * 「自己有没有转录」只认调用方解析好的 `ownResumeId`,不看本地 sdk_session_id:
 * AWB / SSH 项目会话本地那一列恒为绑定串 `awb:<serverSessionId>`,真转录 id 只在
 * Server 上。拿本地列判,进程每被 Server 空闲回收一次,重启时就会再分叉一次。
 */
export function shouldForkFromHostSession(
  row: SideChatForkRow,
  ownResumeId: string | undefined,
): boolean {
  return (
    (row.source === 'side-chat' || !!row.forkedAtMessageId) &&
    typeof row.parentSessionId === 'string' &&
    row.parentSessionId.length > 0 &&
    !ownResumeId
  );
}

/** 合并出带分叉来源的 vendorOptions,保留调用方原有条目。 */
export function withSideChatForkOrigin(
  vendorOptions: Record<string, unknown> | undefined,
  forkFromSdkSessionId: string,
): Record<string, unknown> {
  return { ...(vendorOptions ?? {}), forkFromSdkSessionId };
}

/** 宿主会话的转录标识 + 它属于哪个引擎(DB 侧形态:'cc' | 'codex' | 'pi')。 */
export interface HostResumeTarget {
  resumeId: string;
  /** 宿主的 DB agentKind。真实主任务恒有值;读不到时按未知处理,不分叉。 */
  agentKind?: string | null;
}

/** 本次分叉的处置结果,供调用方留日志(静默跳过会让同类故障无从排查)。 */
export interface SideChatForkOutcome {
  forkFrom?: string;
  skipped?: 'not-applicable' | 'host-transcript-missing' | 'engine-mismatch';
  /** 跳过时的宿主引擎,便于对照本会话引擎。 */
  hostAgentKind?: string | null;
}

/**
 * 把分叉来源写进 createOpts。宿主没有可用转录(从没跑过)时什么都不做 —— 侧边
 * 对话照常以空白会话起,比拿一个坏 resume id 去 spawn 要好。
 */
export async function applySideChatForkOrigin(
  row: SideChatForkRow,
  co: SideChatForkTarget,
  deps: {
    resolveHostResumeId: (hostSessionId: string) => Promise<HostResumeTarget | undefined>;
    /** 读宿主会话的消息(时间正序),用于定位分叉锚点。没有分叉点时不会被调用。 */
    loadHostMessages?: (hostSessionId: string) => Promise<readonly HostTranscriptMessage[]>;
    /**
     * Codex 专用:把"在哪条消息分叉"换算成要 rollback 掉的尾部完整 turn 数。
     * 只在宿主是 codex 且指定了分叉点时调用;抛错或返回 undefined 时该次分叉整段
     * 放弃(不写 vendorOptions),宁可空白辅助对话也不 resume 宿主污染主任务。
     */
    resolveCodexForkTailTurns?: (
      hostSessionId: string,
      forkAtMessageClientId: string,
    ) => Promise<number | undefined>;
  },
): Promise<SideChatForkOutcome> {
  if (!shouldForkFromHostSession(row, co.resumeSessionId)) return { skipped: 'not-applicable' };
  const hostSessionId = row.parentSessionId as string;
  const host = await deps.resolveHostResumeId(hostSessionId);
  if (!host?.resumeId) return { skipped: 'host-transcript-missing' };
  // 宿主的转录标识只有它自己那个引擎认得:换过引擎(辅助对话切 Claude↔Codex)后
  // 拿着宿主 id 去做新引擎的分叉原语,必然在节点侧找不到对应的原生会话。
  // 上下文由切换事务的交接文本承接,这里不再分叉。
  if (normalizeEngine(host.agentKind) !== normalizeEngine(row.agentKind)) {
    return { skipped: 'engine-mismatch', hostAgentKind: host.agentKind ?? null };
  }
  const hostResumeId = host.resumeId;

  if (row.agentKind === 'codex') {
    // Codex:分叉原语是 forkFrom(宿主 threadId) + 要裁掉的尾部 turn 数。桌面这边
    // 只算 tail-turn;真正的原生 turn 边界 thread/fork 在 agent.startSession 里做。
    co.vendorOptions = withSideChatForkOrigin(co.vendorOptions, hostResumeId);
    // 没指定分叉点(从最新处)时不传 turn 数 —— agent 侧默认裁 0 个,即 fork 到最新。
    if (!row.forkedAtMessageId || !deps.resolveCodexForkTailTurns) return { forkFrom: hostResumeId };
    const tailTurns = await deps.resolveCodexForkTailTurns(hostSessionId, row.forkedAtMessageId);
    if (tailTurns === undefined) return { forkFrom: hostResumeId };
    co.vendorOptions = { ...co.vendorOptions, forkTailTurnsToDrop: tailTurns };
    return { forkFrom: hostResumeId };
  }

  // Claude:forkFrom + uuid 锚点(见文件头)。
  co.vendorOptions = withSideChatForkOrigin(co.vendorOptions, hostResumeId);

  // 从某条消息处分叉:再给一个锚点。锚点定不出来就退回"从最新处",
  // 上一行的 forkFromSdkSessionId 已经保证了上下文本身不会丢。
  if (!row.forkedAtMessageId || !deps.loadHostMessages) return { forkFrom: hostResumeId };
  const anchor = resolveForkAnchorUuid(
    await deps.loadHostMessages(hostSessionId),
    row.forkedAtMessageId,
  );
  if (anchor) co.vendorOptions = { ...co.vendorOptions, resumeSessionAt: anchor };
  return { forkFrom: hostResumeId };
}

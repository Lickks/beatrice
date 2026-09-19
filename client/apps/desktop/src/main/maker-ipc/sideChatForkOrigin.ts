/**
 * 侧边对话首启时的"从宿主任务分叉"决策。
 *
 * 侧边对话要能接着主任务往下聊,靠的是让跑在 Server / 本机的 agent 从主任务的转录
 * 分叉出一条新的 —— 桌面不搬运任何对话内容,分叉发生在 agent 那一侧。
 *
 * 这里只负责"要不要分叉、从哪条转录分叉、截到哪";真正的分叉原语两个引擎不同:
 *   - Claude:maker-core 的 claude-code agent 消费 forkFromSdkSessionId + resumeSessionAt
 *     (按 message uuid 截断,SDK forkSession 完成);
 *   - Codex:maker-core 的 codex agent 消费 forkFromSdkSessionId + forkTailTurnsToDrop
 *     (协议无 message uuid,等价于 thread/fork 宿主线程后 rollback 尾部 N 个 turn)。
 *
 * 两边共享同一条不变量:**要么真分叉、要么不动**。一旦 resume 了宿主却没成功 fork,
 * 侧边对话的消息会写进主任务转录 —— 不可逆。
 */

import { claudeResumeSessionId } from '../../shared/awbProfile.js';

/** createOpts 里本模块唯一会碰的字段。结构型别,不绑具体 CreateOpts 定义。 */
export interface SideChatForkTarget {
  vendorOptions?: Record<string, unknown> | undefined;
}

/** reconcile 时读到的会话行(只取本决策要用的列)。 */
export interface SideChatForkRow {
  source?: string | null;
  parentSessionId?: string | null;
  sdkSessionId?: string | null;
  /**
   * 宿主引擎。'codex' 走 tail-turn 分叉,其余(含缺省)走 Claude 的 uuid 锚点分叉。
   * 缺省成 Claude 是为了向后兼容既有调用点与测试(历史上只有 Claude 走这条)。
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
 *   - 是侧边对话,或显式带了分叉点的普通任务(消息旁分叉按钮在 AWB / SSH 会话上
 *     建出的新任务;不带分叉点的普通任务不该继承别人的上下文)
 *   - 挂在某条宿主任务上
 *   - **自己还没有转录**。有了就说明首轮已经跑过、分叉早已完成,再分叉一次会把
 *     自己聊出来的内容整段丢掉。
 *
 * 「还没有转录」不能用裸 `!sdkSessionId` 判:AWB 会话在打开/attach 时会把本地
 * `sessions.sdk_session_id` 写成**绑定串** `awb:<serverSessionId>`(不是真转录),
 * 裸判会把每个 AWB 侧边对话都当成「已经分叉过」,分叉永不发生 —— 实测表现为
 * 侧边对话拿不到宿主上下文(2026-09-15 实报,Codex 侧;Claude 侧同样中招,只是
 * 之前没人注意到这条判据把两种形态混为一谈)。
 *
 * 正确判据是「这个值像不像一个真的 resume id」,`claudeResumeSessionId` 正是这个
 * 过滤器(尽管名字带 claude,chatTransport 读 Server resume_id 时两个引擎共用同一套
 * 约定):空 / 占位符 / `awb:` `resume_` `usage:` `sess_` 前缀一律视为「没有真转录」。
 */
export function shouldForkFromHostSession(row: SideChatForkRow): boolean {
  return (
    (row.source === 'side-chat' || !!row.forkedAtMessageId) &&
    typeof row.parentSessionId === 'string' &&
    row.parentSessionId.length > 0 &&
    !claudeResumeSessionId(row.sdkSessionId)
  );
}

/** 合并出带分叉来源的 vendorOptions,保留调用方原有条目。 */
export function withSideChatForkOrigin(
  vendorOptions: Record<string, unknown> | undefined,
  forkFromSdkSessionId: string,
): Record<string, unknown> {
  return { ...(vendorOptions ?? {}), forkFromSdkSessionId };
}

/**
 * 把分叉来源写进 createOpts。宿主没有可用转录(从没跑过)时什么都不做 —— 侧边
 * 对话照常以空白会话起,比拿一个坏 resume id 去 spawn 要好。
 */
export async function applySideChatForkOrigin(
  row: SideChatForkRow,
  co: SideChatForkTarget,
  deps: {
    resolveHostResumeId: (hostSessionId: string) => Promise<string | undefined>;
    /** 读宿主会话的消息(时间正序),用于定位分叉锚点。没有分叉点时不会被调用。 */
    loadHostMessages?: (hostSessionId: string) => Promise<readonly HostTranscriptMessage[]>;
    /**
     * Codex 专用:把"在哪条消息分叉"换算成要 rollback 掉的尾部完整 turn 数。
     * 只在宿主是 codex 且指定了分叉点时调用;抛错或返回 undefined 时该次分叉整段
     * 放弃(不写 vendorOptions),宁可空白侧边对话也不 resume 宿主污染主任务。
     */
    resolveCodexForkTailTurns?: (
      hostSessionId: string,
      forkAtMessageClientId: string,
    ) => Promise<number | undefined>;
  },
): Promise<void> {
  if (!shouldForkFromHostSession(row)) return;
  const hostSessionId = row.parentSessionId as string;
  const hostResumeId = await deps.resolveHostResumeId(hostSessionId);
  if (!hostResumeId) return;

  if (row.agentKind === 'codex') {
    // Codex:分叉原语是 forkFrom(宿主 threadId) + 要裁掉的尾部 turn 数。桌面这边
    // 只算 tail-turn;真正的 thread/fork + thread/rollback 在 agent.startSession 里做。
    co.vendorOptions = withSideChatForkOrigin(co.vendorOptions, hostResumeId);
    // 没指定分叉点(从最新处)时不传 turn 数 —— agent 侧默认裁 0 个,即 fork 到最新。
    if (!row.forkedAtMessageId || !deps.resolveCodexForkTailTurns) return;
    const tailTurns = await deps.resolveCodexForkTailTurns(hostSessionId, row.forkedAtMessageId);
    if (tailTurns === undefined) return;
    co.vendorOptions = { ...co.vendorOptions, forkTailTurnsToDrop: tailTurns };
    return;
  }

  // Claude:forkFrom + uuid 锚点(见文件头)。
  co.vendorOptions = withSideChatForkOrigin(co.vendorOptions, hostResumeId);

  // 从某条消息处分叉:再给一个锚点。锚点定不出来就退回"从最新处",
  // 上一行的 forkFromSdkSessionId 已经保证了上下文本身不会丢。
  if (!row.forkedAtMessageId || !deps.loadHostMessages) return;
  const anchor = resolveForkAnchorUuid(
    await deps.loadHostMessages(hostSessionId),
    row.forkedAtMessageId,
  );
  if (anchor) co.vendorOptions = { ...co.vendorOptions, resumeSessionAt: anchor };
}

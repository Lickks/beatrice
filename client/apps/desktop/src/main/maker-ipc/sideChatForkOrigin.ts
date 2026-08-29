/**
 * 侧边对话首启时的"从宿主任务分叉"决策。
 *
 * 侧边对话要能接着主任务往下聊,靠的是让服务器上的 Claude 从主任务的转录分叉出
 * 一条新的 —— 桌面不搬运任何对话内容,分叉发生在跑 Claude 的那台机器上。
 *
 * 这里只负责"要不要分叉、从哪条转录分叉";真正把 resume 与 forkSession 绑在一起
 * 的地方在 maker-core 的 claude-code agent(vendorOptions.forkFromSdkSessionId)。
 */

/** createOpts 里本模块唯一会碰的字段。结构型别,不绑具体 CreateOpts 定义。 */
export interface SideChatForkTarget {
  vendorOptions?: Record<string, unknown> | undefined;
}

/** reconcile 时读到的会话行(只取本决策要用的列)。 */
export interface SideChatForkRow {
  source?: string | null;
  parentSessionId?: string | null;
  sdkSessionId?: string | null;
}

/**
 * 该不该让这次 spawn 从宿主任务分叉。
 *
 * 三个条件缺一不可:
 *   - 是侧边对话(普通任务不该继承别人的上下文)
 *   - 挂在某条宿主任务上
 *   - **自己还没有转录**。有了就说明首轮已经跑过、分叉早已完成,再分叉一次会把
 *     侧边对话自己聊出来的内容整段丢掉。
 */
export function shouldForkFromHostSession(row: SideChatForkRow): boolean {
  return (
    row.source === 'side-chat' &&
    typeof row.parentSessionId === 'string' &&
    row.parentSessionId.length > 0 &&
    !row.sdkSessionId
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
  resolveHostResumeId: (hostSessionId: string) => Promise<string | undefined>,
): Promise<void> {
  if (!shouldForkFromHostSession(row)) return;
  const hostResumeId = await resolveHostResumeId(row.parentSessionId as string);
  if (!hostResumeId) return;
  co.vendorOptions = withSideChatForkOrigin(co.vendorOptions, hostResumeId);
}

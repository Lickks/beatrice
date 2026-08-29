/**
 * 侧边对话首启的分叉决策。
 *
 * 单独抽出来是为了让那条不变量可测:**resume 到宿主转录 与 forkSession 必须同真同假**。
 * 一旦 resume 了宿主却没 fork,侧边对话的消息会写进主任务的转录 —— 不可逆。
 */

export interface SideChatForkInput {
  /** 本会话自己的 SDK 转录 id。有值 = 首轮已跑过,分叉早已完成。 */
  ownSdkSessionId?: string | null;
  /** fresh 重建(invalid-resume 自愈):要的是干净起会话,不分叉。 */
  fresh?: boolean;
  /** vendorOptions.forkFromSdkSessionId —— 宿主任务的 SDK 转录 id。 */
  vendorForkFrom?: unknown;
}

export interface SideChatForkDecision {
  /** 非空 = 本次 query 的 resume 目标应改为宿主转录。 */
  forkFrom?: string;
  /** forkFrom 非空时恒为 true —— 两者绑定,调用方无法只取其一。 */
  forkSession: boolean;
}

export function resolveSideChatFork(input: SideChatForkInput): SideChatForkDecision {
  if (input.ownSdkSessionId || input.fresh) return { forkSession: false };
  const forkFrom =
    typeof input.vendorForkFrom === 'string' && input.vendorForkFrom.length > 0
      ? input.vendorForkFrom
      : undefined;
  return forkFrom ? { forkFrom, forkSession: true } : { forkSession: false };
}

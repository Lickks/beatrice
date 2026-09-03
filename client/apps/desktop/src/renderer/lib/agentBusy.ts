/**
 * 会话「忙不忙」的判定 —— 输入框那颗按钮是发送键还是停止键就看它。
 *
 * 单独拎出来是为了能直接单测:原地写在 hook 里的话,测一个布尔表达式要先把整个
 * renderer 依赖图和 jsdom 搭起来。
 */

export interface AgentBusyInput {
  /** 正在流式输出。 */
  isStreaming: boolean;
  /** 供应商侧确实有一轮在跑。 */
  isRunning: boolean;
  /** Codex 插话已 interrupt、follow-up turn 还没起来的空窗。 */
  hasPendingSteer: boolean;
  /** 唤醒桥接 / wake 型后台任务(含远程会话豁免)折算。 */
  hasBackgroundWork: boolean;
  /** 待发队列长度。 */
  pendingQueueLength: number;
  /** 队列被显式暂停(rewind / 崩溃快照恢复)。 */
  queuePaused: boolean;
  /**
   * main 侧留下的重试入口。非空 ⇔ 有一轮失败后停在那里等用户表态,此时队列是
   * **冻住**的(getDrainableHead 见 recovery 即返回 null,不会自己派发)。
   */
  errorRetryText: string | null;
}

export function computeAgentBusy(input: AgentBusyInput): boolean {
  if (input.isStreaming || input.isRunning || input.hasPendingSteer) return true;
  if (input.hasBackgroundWork) return true;
  // 冻住的队列不算忙:里面那条消息不会自己发出去,把它算成忙会让界面显示成
  // 「还在跑」——额度拒发是最容易撞上的一种,而那时一个 token 都没在烧。
  if (input.errorRetryText !== null) return false;
  return input.pendingQueueLength > 0 && !input.queuePaused;
}

/**
 * 授权闸 —— 三条路径各自的放行条件（需求 §4.3）。
 *
 * 关键约束：
 *  - **手动上传**只要求「已登录」（`isTargetConfigured`）。点击按钮本身即用户对这一次
 *    上传的意图，**不看「使用统计」开关**——那是行为埋点的偏好，与排障上传不是一件事；
 *    也**不读「崩溃时自动上传」开关**（连读都不读，见下方注释）。
 *  - **自动上传（崩溃）**额外要求用户显式开启了「崩溃时自动上传」，该开关默认关闭。
 *  - 日志只回**用户自己登录的那台 Server**，不经第三方，所以不再叠一道「已同意《隐私
 *    政策》」——授权边界就是登录本身（见 `logUploadTarget.ts`）。
 *  - **开关判定必须读到最新值**：开发版与正式版共享同一份 userData，用户可能在另一个实例
 *    里刚刚关掉。所以每次判定前先让持久层现读盘（`refreshFromDisk`），不能用进程内的
 *    旧缓存继续上传。
 *  - 开关状态**读不出来时按「未知」处理**：不上传，但允许留下待补传标记，把最终判定留给
 *    下次启动时的可靠读取。
 *
 * 纯逻辑：所有读取注入。
 */

import type { LogUploadReason } from '../../shared/logUpload';

/** 闸的判定结果。三态，不是布尔——`unknown` 与 `denied` 对待补传标记的处置完全不同。 */
export type GateVerdict =
  /** 放行。 */
  | { kind: 'allowed' }
  /**
   * 明确拒绝（未登录 / 开关关闭）。`crash-auto-off` 命中时必须**清掉**已有的待补传标记：
   * 用户关闭授权后不得在下次启动偷偷补传（需求 §4.3 末条）。`not-configured` 不清——
   * 未登录只是「现在传不了」，不是撤回授权（见 uploadRunner）。
   */
  | { kind: 'denied'; reason: 'not-configured' | 'crash-auto-off' }
  /**
   * 结论不明确（持久层读不出来，典型是启动极早期）。**不上传、也不清标记**：
   * 清掉等于用一次读取失败永久丢掉一个崩溃现场。
   */
  | { kind: 'unknown' };

export interface ConsentGateDeps {
  /** 当前是否登录着一台 Server（= 有地方可传）。 */
  isTargetConfigured(): boolean;
  /**
   * 让持久层现读盘（`invalidateIfChanged()`）。抛异常视为读取失败 → `unknown`。
   * 跨实例正确性全靠这一下。
   */
  refreshFromDisk(): void;
  /**
   * 「崩溃时自动上传」开关。读不出来时抛异常，不要返回 false（那会被当成明确拒绝，
   * 而明确拒绝会清掉待补传标记 —— 一次读取故障就永久丢掉一个崩溃现场）。
   * 只在自动路径上被调用——手动路径不看这个开关，所以也不该被它的读取故障牵连。
   */
  readCrashAutoUploadEnabled(): boolean;
}

export function evaluateGate(deps: ConsentGateDeps, reason: LogUploadReason): GateVerdict {
  // 未登录排在最前:没有可传的目标时不该去碰任何持久状态,也不该产生任何标记。
  if (!deps.isTargetConfigured()) return { kind: 'denied', reason: 'not-configured' };

  // 手动路径到此为止:**不读崩溃开关**。读了就得处理它读不出来的情况,而那会让
  // 「崩溃自动上传偏好文件损坏」把用户主动点的上传也一起堵掉 —— 恰好是用户最需要交日志的
  // 时候(2026-08-04 review P2)。手动上传的放行条件里本来就没有这个开关。
  if (reason === 'manual') return { kind: 'allowed' };

  let crashAutoEnabled: boolean;
  try {
    deps.refreshFromDisk();
    crashAutoEnabled = deps.readCrashAutoUploadEnabled();
  } catch {
    return { kind: 'unknown' };
  }
  if (!crashAutoEnabled) return { kind: 'denied', reason: 'crash-auto-off' };
  return { kind: 'allowed' };
}

/** 手动入口是否可用（设置页据此禁用按钮并给出可区分提示）。 */
export function isManualUploadAvailable(deps: ConsentGateDeps): boolean {
  return evaluateGate(deps, 'manual').kind === 'allowed';
}

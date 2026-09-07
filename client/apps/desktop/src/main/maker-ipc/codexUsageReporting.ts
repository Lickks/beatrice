/**
 * Codex done 事件 → AWB Server 计量上报的判定与字段翻译(纯函数,零 IO)。
 *
 * 从 register.ts 的事件处理闭包里抠出来,单独给一条:那段代码整体包在
 * `try/catch` 里 fire-and-forget,判断条件或字段名写错时表现是"codex 出字一切
 * 正常,但管理端 turns 表一条记录都没有"——静默、没有任何报错能提示回来。抠成
 * 纯函数才有可能在不起 AWB Server 的情况下钉住这条判断本身。
 *
 * 调用方(register.ts)负责:await modelPromise 拿 model、randomUUID() 生成
 * turnGroup、以及最终调用 `reportAwbTurnUsage`——这些要么异步、要么随机,不属于
 * "给定输入该不该报、报什么" 这条纯判断。
 */
import { isAwbBackedSession } from '../../shared/awbProfile.js';
import { codexUsageToTokens } from '../turnCostBroadcaster.js';
import type { AwbUsageReportPayload } from '../awb/usageReport.js';

export interface CodexAwbUsageReportContext {
  /** 同一 SDK 回合内的续跑(如自动重连)不是产品意义上的新一轮,不重复计量。 */
  isContinuationBoundary: boolean;
  /** codex done.data.usage;非对象 / 缺失都视为没有可上报的用量。 */
  usage: unknown;
  sessionId: string;
  workDir: string | null | undefined;
  remoteHostId: string | null | undefined;
  /** 本轮 codex app-server 的 threadId(`session.sdkSessionId`);未就绪时是 '<pending>'。 */
  sdkSessionId: string | null | undefined;
}

/**
 * 把一次 codex done 事件翻成 `reportAwbTurnUsage` 的入参(缺 `model` /
 * `turnGroup`,由调用方补上);不该上报时返回 `null`。
 *
 * 只对 AWB-backed(`awb://` 与 `ssh://` 项目同样跑在 Server 上,消耗同一份账号
 * 配额)上报 —— 本机直连的 codex 会话走的是另一条本机账本,不进 Server 的
 * turns 表。
 */
export function buildAwbCodexUsageReport(
  ctx: CodexAwbUsageReportContext,
): Omit<AwbUsageReportPayload, 'model' | 'turnGroup'> | null {
  if (ctx.isContinuationBoundary) return null;
  if (!ctx.usage || typeof ctx.usage !== 'object') return null;
  if (!ctx.remoteHostId) return null;
  if (!isAwbBackedSession(ctx.workDir, ctx.remoteHostId)) return null;
  const tokens = codexUsageToTokens(ctx.usage as Parameters<typeof codexUsageToTokens>[0]);
  return {
    desktopSessionId: ctx.sessionId,
    // threadId 是 codex 的 resume 标识, Server 按会话行的 engine 归一化后存进
    // sessions.resume_id。不报它, 冷启动的 codex 会话在 Server 上永远没有 resume
    // 可取 —— 本地那份已被 attach 的 `awb:` 绑定盖掉, 结果是静默开一条新对话。
    sdkSessionId: ctx.sdkSessionId ?? null,
    inputTokens: tokens.inputTokens,
    outputTokens: tokens.outputTokens,
    cacheReadTokens: tokens.cacheReadTokens,
    cacheCreationTokens: tokens.cacheCreateTokens,
    // codex SDK 不报 cost。平台按 token 计量,这里不编一个价 —— 与原调用点
    // 注释同一决策(决策 4:展示口径走限流百分比,计量口径用 turns 表 token 累计)。
    totalCostUsd: null,
  };
}

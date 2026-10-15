/**
 * 平台记账的轮次分组号(`turn_group`),两个引擎共用。
 *
 * 后台子 agent / workflow 还在跑时,SDK 那一轮收尾的 `done` 会被标成续跑边界
 * (`turnContinuationId`),产品轮要等后台任务回来、自动续跑完才结束。每个 SDK 轮的
 * 用量都要报,但它们同属一个产品轮:共用一个分组号,Server 按它去重数轮次。
 *
 * 必须在事件处理里同步取,不能放进异步上报里取 —— 否则边界与收尾的先后会乱。
 */
import { randomUUID } from 'node:crypto';

const openGroupBySession = new Map<string, string>();
const lastGroupBySession = new Map<string, string>();

/** 取本次 `done` 的分组号:续跑边界沿用并保留,产品轮收尾沿用后释放。 */
export function takeAwbUsageTurnGroup(sessionId: string, isContinuationBoundary: boolean): string {
  const group = openGroupBySession.get(sessionId) ?? randomUUID();
  if (isContinuationBoundary) openGroupBySession.set(sessionId, group);
  else openGroupBySession.delete(sessionId);
  lastGroupBySession.set(sessionId, group);
  return group;
}

/**
 * 补报那段没进任何 done 的用量时用:它属于最近那个产品轮(还开着就是它,刚收尾也是它
 * —— 用户 Stop 时合成终态先到、进程关掉后补报才到),不另算一轮,也不改分组状态。
 */
export function peekAwbUsageTurnGroup(sessionId: string): string {
  return openGroupBySession.get(sessionId) ?? lastGroupBySession.get(sessionId) ?? randomUUID();
}

/** 会话关闭时丢掉没等到收尾的分组号。 */
export function clearAwbUsageTurnGroup(sessionId: string): void {
  openGroupBySession.delete(sessionId);
  lastGroupBySession.delete(sessionId);
}

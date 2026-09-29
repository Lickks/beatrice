/**
 * openSideChatTab —— 「辅助对话」的统一程序入口(`/side`、右侧栏「+」、选中文字「在辅助对话中提问」共用)。
 *
 * 与 web-browser 同构:**每次都是新页签**,不做单例。辅助对话的用途就是随手岔
 * 开问一句,岔第二条、第三条是正常需求;做成单例反而会把上一条顶掉。
 *
 * 会话本身不在这里建 —— tab 挂载后由 side-chat plugin 的 TabBody 建,建出来的
 * id 落回 tab state。这样"开页签"和"建会话"各失败各的,不会留下一个指向不存在
 * 会话的空页签。
 */

import type { ChatQuote } from '@/lib/chatQuotes';

import { addTab, ensureHydrated } from '../store';
import { routeSidebarCommand } from './detachedSidebarRouting';
import { requestRightSidebarVisibility } from './sidebarCommands';
import { yieldSidebarToTabs } from '../../workspace-terminal/useTerminalDock';

export async function openSideChatTab(
  sessionId: string,
  options: {
    userInitiated?: boolean;
    forkAtMessageClientId?: string | null;
    /** 建好后作为引用放进辅助对话输入框的选中文字。 */
    quote?: ChatQuote;
  } = {},
): Promise<void> {
  const userInitiated = options.userInitiated !== false;
  const forkAt = options.forkAtMessageClientId || null;
  const routeResult = await routeSidebarCommand(
    {
      type: 'open-side-chat',
      sessionId,
      ...(forkAt ? { forkAtMessageClientId: forkAt } : {}),
      ...(options.quote ? { quote: options.quote } : {}),
    },
    { userInitiated },
  );
  if (routeResult !== 'attached') {
    if (routeResult !== 'routed') return;
    requestRightSidebarVisibility('open', { sessionId, userInitiated });
    return;
  }
  // 与 openUrlInSidebarBrowser 同因:用户可能刚切到会话就敲 /side,Shell 的
  // 异步 list 还没回包,直接 addTab 会和后到的结果互相覆盖。
  await ensureHydrated(sessionId);
  await addTab(sessionId, 'side-chat', {
    sessionId: null,
    ...(forkAt ? { forkAtMessageClientId: forkAt } : {}),
    ...(options.quote ? { pendingQuote: options.quote } : {}),
  });
  yieldSidebarToTabs();
  requestRightSidebarVisibility('open', { sessionId, userInitiated });
}

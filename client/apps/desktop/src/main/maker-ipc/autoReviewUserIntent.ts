import { joinChatQuoteTextSegments, parseChatQuoteSegments } from '@cindy/maker-shared/chat-quotes';
import { projectPersistedAgentFacingUserText } from '@cindy/maker-shared/agent-input-projection';

import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';

function parseContent(content: unknown): Record<string, unknown> | string | null {
  if (typeof content === 'string') {
    try {
      content = JSON.parse(content);
    } catch {
      return content as string;
    }
  }
  if (!content || typeof content !== 'object' || Array.isArray(content)) return null;
  return content as Record<string, unknown>;
}

/** 只取用户本人写下的纯文本；带附件 / 引用 / 粘贴区间的内容返回 null，交给下一档判定。 */
export function readAutoReviewUserText(content: unknown): string | null {
  const value = parseContent(content);
  if (typeof value === 'string') return value;
  if (!value || typeof value.text !== 'string') return null;
  if (
    value.quotesEncoded === true ||
    [
      'images',
      'files',
      'mentions',
      'sessionReferences',
      'agentReferences',
      'references',
      'pastedTextRanges',
    ].some((key) => Array.isArray(value[key]) && (value[key] as unknown[]).length > 0)
  )
    return null;
  return value.text;
}

/**
 * 带资源的消息：只有落库正文投影与真正发给 agent 的文本一致时才认用户写的那段字；
 * 粘贴内容与附带的会话转录是证据而不是指令，一律不认。
 */
export function currentAutoReviewResourceIntent(content: unknown, wireText: string): string {
  const value = parseContent(content);
  if (!value || typeof value === 'string' || typeof value.text !== 'string') return '';
  if (projectPersistedAgentFacingUserText(value) !== wireText) return '';
  if (
    ['pastedTextRanges', 'sessionReferences', 'agentReferences'].some(
      (key) => Array.isArray(value[key]) && (value[key] as unknown[]).length > 0,
    )
  )
    return '';
  return value.quotesEncoded === true
    ? joinChatQuoteTextSegments(parseChatQuoteSegments(value.text))
    : value.text;
}

/**
 * 队列项派发给 auto-review 的「用户原始消息内容」（AUTO_REVIEW_SOURCE_CONTENT）。
 * 自动续跑 / 合成触发 / orca・scheduler・send_to_session 来源都不是用户本人此刻的授权，
 * 返回空串：auto-review 按「本轮无新授权」裁决，而不是把装饰文本当成用户同意。
 */
export function autoReviewSourceContentForQueuedItem(item: AgentInputQueuedMessage): string {
  if (item.autoResume || item.originalSyntheticTrigger !== undefined || item.origin) return '';
  return (
    readAutoReviewUserText(item.persistedContent) ??
    currentAutoReviewResourceIntent(item.persistedContent, item.text)
  );
}

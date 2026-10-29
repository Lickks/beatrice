/**
 * 对话缓存的实时更新（照 Multica use-realtime-sync.ts 的 chat:message / chat:done / task:* 处理）：
 *
 * - `chat:message`：载荷里的消息直接并进该对话的消息缓存（已有同 id 的不动），没人看过的对话不攒
 * - `chat:quick_actions`：补进对应那条回复的预测
 * - `chat:done`：重取最新一页消息、在跑 / 排队、待恢复的输入
 * - `run:*`（带 chat_id）：该对话的在跑 / 排队失效重取，同一个 key 100ms 内合并成一次
 * - 运行的步骤（`run:message`）不在这里，见 `runMessages.ts`
 */
import type { QueryClient, QueryKey } from '@tanstack/react-query';

import type { ChatMessage, ChatQuickAction } from '../chat/model';
import type { TeamEvent } from '../events';
import { chatDetailKeys, type ChatMessagesData } from './chatKeys';

const DEBOUNCE_MS = 100;

type Payload = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface ChatSync {
  handle: (event: TeamEvent) => void;
  dispose: () => void;
}

/** 消息按 id 并进列表：已有的不动，没有的接在末尾 */
export function appendMessage(data: ChatMessagesData, message: ChatMessage): ChatMessagesData {
  return data.messages.some((m) => m.id === message.id) ? data : { ...data, messages: [...data.messages, message] };
}

export function createChatSync(qc: QueryClient): ChatSync {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const soon = (key: QueryKey) => {
    const id = JSON.stringify(key);
    clearTimeout(timers.get(id));
    timers.set(
      id,
      setTimeout(() => {
        timers.delete(id);
        void qc.invalidateQueries({ queryKey: key });
      }, DEBOUNCE_MS),
    );
  };

  return {
    handle(event) {
      const type = event.type;
      const p = (event.payload ?? {}) as Payload;
      const chatId = p.chat_id as string | undefined;
      if (!chatId) return;
      if (type === 'chat:message') {
        const message = p.message as ChatMessage | undefined;
        const key = chatDetailKeys.messages(chatId);
        const cached = qc.getQueryData<ChatMessagesData>(key);
        if (cached && message?.id) qc.setQueryData<ChatMessagesData>(key, appendMessage(cached, message));
        else soon(key);
        soon(chatDetailKeys.pending(chatId));
      } else if (type === 'chat:quick_actions') {
        const key = chatDetailKeys.messages(chatId);
        const cached = qc.getQueryData<ChatMessagesData>(key);
        const id = String(p.message_id ?? '');
        const actions = (p.quick_actions as ChatQuickAction[] | undefined) ?? [];
        if (cached) qc.setQueryData<ChatMessagesData>(key, { ...cached, messages: cached.messages.map((m) => (m.id === id ? { ...m, quick_actions: actions } : m)) });
      } else if (type === 'chat:done') {
        soon(chatDetailKeys.messages(chatId));
        soon(chatDetailKeys.pending(chatId));
        soon(chatDetailKeys.restores(chatId));
      } else if (type.startsWith('run:')) soon(chatDetailKeys.pending(chatId));
    },
    dispose() {
      timers.forEach(clearTimeout);
      timers.clear();
    },
  };
}

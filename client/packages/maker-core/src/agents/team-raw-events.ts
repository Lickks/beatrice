import { createAsyncQueue } from './shared/async-queue.js';
import { UsageTracker } from './shared/usage-tracker.js';
import type { AgentEvent } from '../types/events.js';
import {
  newRuntimeState as newClaudeRuntimeState,
  translateSdkMessage,
  type TurnState as ClaudeTurnState,
} from './claude-code/translator.js';
import {
  newCodexRuntimeState,
  translateAgentMessageDelta,
  translateErrorNotification,
  translateItemNotification,
  translatePlanUpdatedNotification,
} from './codex/translator.js';

const log = { info() {}, warn() {}, debug() {} };
const noop = () => {};

function claudeTurn(): ClaudeTurnState {
  return {
    text: '', toolUses: 0, apiCalls: 0, sawCompactBoundary: false, hasEmittedText: false,
    uiEmittedText: '', pendingApiError: null, interruptRequested: false, generation: 0,
    interruptGeneration: 0, lastAssistantMsgHadSubstance: true,
  };
}

/**
 * Team 历史 / 实时事件的唯一翻译入口。它只创建短生命周期的翻译状态，
 * 不接入 makerChatStore 的本地 SQLite 持久化；调用方仍按 sessionId 交给同一 reducer。
 */
export function translateTeamRawEvent(engine: 'claude' | 'codex', raw: Record<string, unknown>): AgentEvent[] {
  const queue = createAsyncQueue<AgentEvent>();
  if (engine === 'claude') {
    const tracker = new UsageTracker();
    translateSdkMessage(raw, queue, {
      rt: newClaudeRuntimeState(), turn: claudeTurn(), log,
      getModel: () => '', getEffort: () => '', getPermissionMode: () => '',
      onSessionId: noop, getSdkSessionId: () => undefined, getLogTitle: () => undefined,
      tracker,
    });
  } else {
    const ctx = { rt: newCodexRuntimeState(), log };
    const method = String(raw.method || '');
    const params = (raw.params && typeof raw.params === 'object' ? raw.params : {}) as never;
    if (method === 'item/started' || method === 'item/updated' || method === 'item/completed') {
      translateItemNotification(method.slice('item/'.length) as 'started' | 'updated' | 'completed', params, queue, ctx);
    } else if (method === 'item/agentMessage/delta') {
      translateAgentMessageDelta(params, queue, ctx);
    } else if (method === 'turn/plan/updated') {
      translatePlanUpdatedNotification(params, queue);
    } else if (method === 'error') {
      translateErrorNotification(params, queue, ctx);
    }
  }
  queue.end();
  return queue.drain?.() ?? [];
}

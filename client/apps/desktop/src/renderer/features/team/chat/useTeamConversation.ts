import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueries } from '@tanstack/react-query';
import { buildTurnUsageDetails } from '../../../../shared/turnUsageDetails';
import { teamApi } from '../api';
import { teamQueryClient } from '../query/client';
import { splitIssueRef } from './model';
import { conversationNotifyDelayMs, createInitialState, isDeferrableConversationEvent, reduceConversationEvent, type SessionChatState, type ChatMessage as NativeMessage } from '@/lib/makerChatStore';
import type { TeamConversationEvent, TeamConversationAnchor, TeamConversationMedia } from '../../../../shared/teamConversation';
import type { TurnChangeSetDetail } from '../../../../shared/turnChangeSet';
import { useTeamEvents } from '../events';
import type { ChatMessage } from './model';

export interface NativeConversation {
  state: SessionChatState | null;
  generation: string;
  revision: number;
  loaded: boolean;
  visibilityAuthoritative: boolean;
  error: unknown;
  events: TeamConversationEvent[];
  anchors: TeamConversationAnchor[];
  messageRuns: Record<string, string>;
  visibleRunIds: string[];
  media: TeamConversationMedia[];
  turnChangeSets: TurnChangeSetDetail[];
}
const initial = (): NativeConversation => ({ state: null, generation: '', revision: 0, loaded: false, visibilityAuthoritative: false, error: null, events: [], anchors: [], messageRuns: {}, visibleRunIds: [], media: [], turnChangeSets: [] });

/** A per-view cursor: reconnect invalidations are serialized and a missed notification is repaired by replay. */
export function useTeamConversation(chatId: string | null) {
  const [snapshot, setSnapshot] = useState<NativeConversation>(initial);
  const refreshRef = useRef<(reset?: boolean) => void>(() => {});
  useEffect(() => {
    setSnapshot(initial());
    if (!chatId) return;
    let disposed = false;
    let busy = false;
    let requested = false;
    // 进页面不要求主进程重建：它已有的投影直接给完整快照，再从游标往后补。
    let resetRequested = false;
    let cursor = 0;
    let current = initial();
    // 和 Solo 同一个刷新节奏：文字增量、工具 / 思考这类高频事件攒到下一拍（32ms，打字时 250ms）再渲染；
    // 首次加载、重建、结束 / 出错 / 交互这些控制事件立刻渲染，顺带带上已攒着的。
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const publish = (urgent: boolean) => {
      if (urgent) {
        if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
        setSnapshot(current);
      } else if (!flushTimer) {
        flushTimer = setTimeout(() => { flushTimer = null; if (!disposed) setSnapshot(current); }, conversationNotifyDelayMs());
      }
    };
    const refresh = async (reset = false) => {
      requested = true;
      resetRequested ||= reset;
      if (busy) return;
      busy = true;
      try {
        while (requested && !disposed) {
          requested = false;
          const replace = resetRequested;
          resetRequested = false;
          const page = await window.electronAPI.team.replayConversation({ chatId, afterSeq: cursor, ...(replace ? { reset: true } : {}) });
          if (disposed) return;
          const restart = replace || page.reset === true || current.generation !== page.generation;
          let state = restart ? null : current.state;
          const events = restart ? [] : [...current.events];
          const messageRuns = restart ? {} : { ...current.messageRuns };
          const seen = new Set(events.map((entry) => `${entry.generation}:${entry.seq}:${entry.eventIndex}`));
          let urgent = restart || !current.loaded;
          let fresh = 0;
          for (const entry of [...page.events].sort((a, b) => a.seq - b.seq || a.eventIndex - b.eventIndex)) {
            const key = `${entry.generation}:${entry.seq}:${entry.eventIndex}`;
            if (seen.has(key)) continue;
            seen.add(key);
            fresh++;
            urgent ||= !isDeferrableConversationEvent(entry.event);
            const previousLength = state?.messages.length ?? 0;
            state = reduceConversationEvent(state ?? createInitialState(entry.engine === 'codex' ? 'codex' : 'claude-code'), entry);
            for (let index = previousLength; index < state.messages.length; index++) messageRuns[state.messages[index].clientId] = entry.runId;
            events.push(entry);
          }
          cursor = page.next_cursor ?? page.high_watermark;
          current = { state, events, anchors: page.anchors, visibleRunIds: page.visibleRunIds, media: page.media, turnChangeSets: page.turnChangeSets, messageRuns, generation: page.generation, revision: page.revision, loaded: true, visibilityAuthoritative: page.high_watermark > 0, error: null };
          // 没有新事件的对账页只可能带来锚点、媒体这类元数据变化，不攒
          publish(urgent || fresh === 0);
          if (cursor < page.high_watermark) requested = true;
        }
      } catch (error) {
        if (!disposed) { current = { ...current, error }; publish(true); }
      } finally { busy = false; }
    };
    refreshRef.current = (reset) => { void refresh(reset); };
    void refresh();
    const reconcile = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      void refresh();
    }, 2000);
    return () => { disposed = true; window.clearInterval(reconcile); if (flushTimer) clearTimeout(flushTimer); refreshRef.current = () => {}; };
  }, [chatId]);
  useTeamEvents((event) => {
    if (event.type === 'reset' || (event.type === 'connection' && event.state === 'open')) refreshRef.current(true);
    else if (event.payload?.chat_id === chatId && ['chat:engine_event', 'chat:done', 'chat:command_result'].includes(event.type)) refreshRef.current();
  });
  const refresh = useCallback(() => refreshRef.current(), []);
  return { ...snapshot, refresh };
}

/** Only root prose reaches the reply renderer and can carry CP attachment metadata. */
export function isConversationMetadataReply(message: NativeMessage): boolean {
  return message.role === 'assistant' && !message.parentToolUseId && !message.systemCardType;
}

/** Metadata supplies user attachments/failures; raw events alone supply agent prose. */
export function conversationMessages(native: NativeConversation, metadata: ChatMessage[], pendingRunIds: readonly string[] = []): NativeMessage[] {
  const raw = native.state?.messages ?? [];
  const rawRuns = new Set(native.events.map((entry) => entry.runId));
  const failedRuns = new Set(metadata.filter((message) => message.failure_reason).map((message) => message.run_id));
  const rows = raw.filter((message) => !(message.role === 'error' && failedRuns.has(native.messageRuns[message.clientId])));
  const visible = new Set([...native.visibleRunIds, ...pendingRunIds]);
  for (const message of metadata) {
    // 已忽略的失败回复整条不显示；它的原始报错行已经由上面的 failedRuns 过滤掉
    if (message.failure_dismissed) continue;
    if (native.loaded && native.visibilityAuthoritative && message.run_id && !visible.has(message.run_id) && !rawRuns.has(message.run_id)) continue;
    if (message.role === 'assistant' && !message.failure_reason && message.run_id && rawRuns.has(message.run_id)) {
      if (!raw.some((row) => isConversationMetadataReply(row) && native.messageRuns[row.clientId] === message.run_id)) rows.push({ clientId: message.id, role: 'assistant', content: message.content === 'Stopped.' ? message.content : '', createdAt: message.created_at });
      continue;
    }
    if (rows.some((row) => row.clientId === message.id)) continue;
    rows.push({ clientId: message.id, role: message.failure_reason ? 'error' : message.role, content: message.role === 'user' ? splitIssueRef(message.content).text : message.content, createdAt: message.created_at, ...(message.failure_reason ? { errorReason: message.failure_reason } : {}) } as NativeMessage);
  }
  return rows.sort((a, b) => Date.parse(a.createdAt ?? '') - Date.parse(b.createdAt ?? ''));
}

interface ConversationRunMetadata {
  id: string;
  model: string;
  status: string;
  started_at?: string | null;
  completed_at?: string | null;
  usage: { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_creation_tokens: number; cost_usd: number };
}

/** Shared query cache deduplicates the same run across page, dock and floating views. */
export function useConversationRunMetadata(runIds: readonly string[], activeRunId: string | null) {
  const ids = [...new Set(runIds)].sort();
  const queries = useQueries({ queries: ids.map((id) => ({
    queryKey: ['team', 'conversation-run', id],
    queryFn: () => teamApi.get<ConversationRunMetadata>(`/team/v1/runs/${encodeURIComponent(id)}`),
    staleTime: 1000,
    refetchInterval: (query: { state: { data?: ConversationRunMetadata } }) => id === activeRunId || !query.state.data?.completed_at ? 2000 : false,
  })) }, teamQueryClient);
  return new Map(ids.flatMap((id, index) => queries[index].data ? [[id, queries[index].data!] as const] : []));
}

export function applyConversationRunMetadata(messages: NativeMessage[], native: NativeConversation, metadata: ChatMessage[], runs: ReadonlyMap<string, ConversationRunMetadata>): NativeMessage[] {
  const finals = new Map<string, string>();
  for (const message of messages) {
    const runId = native.messageRuns[message.clientId] ?? metadata.find((entry) => entry.id === message.clientId)?.run_id;
    if (runId && isConversationMetadataReply(message)) finals.set(runId, message.clientId);
  }
  return messages.map((message) => {
    const runId = native.messageRuns[message.clientId] ?? metadata.find((entry) => entry.id === message.clientId)?.run_id;
    const run = runId ? runs.get(runId) : undefined;
    if (!run || finals.get(runId!) !== message.clientId || !run.completed_at) return message;
    const usage = run.usage;
    const details = buildTurnUsageDetails({ inputTokens: usage.input_tokens, outputTokens: usage.output_tokens, cacheReadTokens: usage.cache_read_tokens, cacheCreateTokens: usage.cache_creation_tokens, model: run.model, turnDurationMs: run.started_at ? Date.parse(run.completed_at) - Date.parse(run.started_at) : undefined });
    return { ...message, turnUsageDetails: details ?? undefined, ...(usage.cost_usd > 0 ? { turnCostUsd: usage.cost_usd, turnCostIsEstimate: true } : {}) };
  });
}

/** Only CP user metadata owns visible turn cards; replay row ids are not user ids. */
export function conversationTurnChangeSets(native: NativeConversation, metadata: ChatMessage[]): TurnChangeSetDetail[] {
  return native.turnChangeSets.flatMap((detail) => {
    const owner = metadata.find((message) => message.role === 'user' && message.run_id === detail.anchorRunId);
    return owner ? [{ ...detail, anchorClientId: owner.id }] : [];
  });
}

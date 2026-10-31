import { useCallback, useEffect, useRef, useState } from 'react';
import { createInitialState, reduceConversationEvent, type SessionChatState, type ChatMessage as NativeMessage } from '@/lib/makerChatStore';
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
    let resetRequested = true;
    let cursor = 0;
    let current = initial();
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
          for (const entry of [...page.events].sort((a, b) => a.seq - b.seq || a.eventIndex - b.eventIndex)) {
            const key = `${entry.generation}:${entry.seq}:${entry.eventIndex}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const previousLength = state?.messages.length ?? 0;
            state = reduceConversationEvent(state ?? createInitialState(entry.engine === 'codex' ? 'codex' : 'claude-code'), entry);
            for (let index = previousLength; index < state.messages.length; index++) messageRuns[state.messages[index].clientId] = entry.runId;
            events.push(entry);
          }
          cursor = page.next_cursor ?? page.high_watermark;
          current = { state, events, anchors: page.anchors, visibleRunIds: page.visibleRunIds, media: page.media, turnChangeSets: page.turnChangeSets, messageRuns, generation: page.generation, revision: page.revision, loaded: true, visibilityAuthoritative: page.high_watermark > 0, error: null };
          setSnapshot(current);
          if (cursor < page.high_watermark) requested = true;
        }
      } catch (error) {
        if (!disposed) setSnapshot({ ...current, error });
      } finally { busy = false; }
    };
    refreshRef.current = (reset) => { void refresh(reset); };
    void refresh(true);
    return () => { disposed = true; refreshRef.current = () => {}; };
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
    if (native.loaded && native.visibilityAuthoritative && message.run_id && !visible.has(message.run_id) && !rawRuns.has(message.run_id)) continue;
    if (message.role === 'assistant' && !message.failure_reason && message.run_id && rawRuns.has(message.run_id)) {
      if (!raw.some((row) => isConversationMetadataReply(row) && native.messageRuns[row.clientId] === message.run_id)) rows.push({ clientId: message.id, role: 'assistant', content: message.content === 'Stopped.' ? message.content : '', createdAt: message.created_at });
      continue;
    }
    if (rows.some((row) => row.clientId === message.id)) continue;
    rows.push({ clientId: message.id, role: message.failure_reason ? 'error' : message.role, content: message.content, createdAt: message.created_at, ...(message.failure_reason ? { errorReason: message.failure_reason } : {}) } as NativeMessage);
  }
  return rows.sort((a, b) => Date.parse(a.createdAt ?? '') - Date.parse(b.createdAt ?? ''));
}

/** Only CP user metadata owns visible turn cards; replay row ids are not user ids. */
export function conversationTurnChangeSets(native: NativeConversation, metadata: ChatMessage[]): TurnChangeSetDetail[] {
  return native.turnChangeSets.flatMap((detail) => {
    const owner = metadata.find((message) => message.role === 'user' && message.run_id === detail.anchorRunId);
    return owner ? [{ ...detail, anchorClientId: owner.id, isReversible: false }] : [];
  });
}

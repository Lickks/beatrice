import type { TeamConversationAnchor } from '../../../../shared/teamConversation';
import { teamApi } from '../api';
import { subscribeTeamEvents } from '../events';

export interface ConversationCommandResult {
  command_id: string;
  status: string;
  revision: number;
  generation: string;
  result?: { target_chat_id?: string };
  error?: unknown;
}

export function latestFinishedReplyAnchor(
  anchors: readonly TeamConversationAnchor[],
  finishedRunIds: readonly string[],
  replyIds: ReadonlySet<string>,
) {
  const finished = new Set(finishedRunIds);
  // Native completion markers and tool events also carry anchors. The fork needs a reply event.
  return anchors.findLast((anchor) =>
    anchor.kind === 'assistant' && anchor.clientId && replyIds.has(anchor.clientId) &&
    finished.has(anchor.runId) && anchor.sessionId &&
    (anchor.engine === 'claude' ? anchor.assistantUuid : anchor.turnId || anchor.threadStart));
}

export function commandAnchor(anchor: TeamConversationAnchor) {
  return {
    kind: anchor.kind,
    session_id: anchor.sessionId,
    user_uuid: anchor.userUuid,
    assistant_uuid: anchor.assistantUuid,
    turn_id: anchor.turnId,
    thread_start: anchor.threadStart,
    seq: anchor.seq,
    run_id: anchor.runId,
  };
}

const TERMINAL = new Set(['completed', 'succeeded', 'failed', 'rejected', 'cancelled']);

/** Preserve one idempotency key per user action and wait for its engine acknowledgement. */
export async function conversationCommand(chatId: string, body: Record<string, unknown>): Promise<ConversationCommandResult> {
  const path = `/team/v1/chats/${chatId}/commands`;
  let commandId: string | undefined;
  let received: ConversationCommandResult | undefined;
  let needsCheck = false;
  let checking = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finished = Promise.withResolvers<ConversationCommandResult>();

  const reconcile = async () => {
    if (!commandId || checking) { needsCheck = true; return; }
    checking = true;
    try {
      do {
        needsCheck = false;
        const result = await teamApi.get<ConversationCommandResult>(`${path}/${commandId}`);
        if (TERMINAL.has(result.status)) {
          finished.resolve(result);
          return;
        }
      } while (needsCheck);
    } catch {
      // A reconnect can retry. The deadline still bounds how long this action waits.
    } finally {
      checking = false;
    }
  };

  const off = subscribeTeamEvents((event) => {
    if (event.type === 'reset' || (event.type === 'connection' && event.state === 'open')) {
      void reconcile();
      return;
    }
    const payload = event.payload;
    if (event.type !== 'chat:command_result' || payload?.chat_id !== chatId ||
        typeof payload.command_id !== 'string' || typeof payload.status !== 'string' ||
        !TERMINAL.has(payload.status)) return;
    const result = payload as unknown as ConversationCommandResult;
    if (result.command_id === commandId) finished.resolve(result);
    else if (!commandId) received = result;
  });

  try {
    let result = await teamApi.post<ConversationCommandResult>(path, { ...body, request_id: crypto.randomUUID() });
    commandId = result.command_id;
    if (!TERMINAL.has(result.status)) {
      if (received?.command_id === commandId) finished.resolve(received);
      // Covers a completion before the stream's first ready and before the POST response.
      void reconcile();
      timer = setTimeout(() => finished.reject(new Error('Command acknowledgement timed out')), 60_000);
      result = await finished.promise;
    }
    if (result.error || ['failed', 'rejected', 'cancelled'].includes(result.status)) {
      throw new Error(typeof result.error === 'string' ? result.error : JSON.stringify(result.error ?? result.status));
    }
    return result;
  } finally {
    clearTimeout(timer);
    off();
  }
}

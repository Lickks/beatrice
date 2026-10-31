import { teamApi } from '../api';

export interface ConversationCommandResult {
  command_id: string;
  status: string;
  revision: number;
  generation: string;
  result?: { target_chat_id?: string };
  error?: unknown;
}

/** Preserve one idempotency key per user action and wait for the engine acknowledgement. */
export async function conversationCommand(chatId: string, body: Record<string, unknown>): Promise<ConversationCommandResult> {
  let result = await teamApi.post<ConversationCommandResult>(`/team/v1/chats/${chatId}/commands`, { ...body, request_id: crypto.randomUUID() });
  const deadline = Date.now() + 60_000;
  while (!['completed', 'succeeded', 'failed', 'rejected', 'cancelled'].includes(result.status)) {
    if (Date.now() >= deadline) throw new Error('Command acknowledgement timed out');
    await new Promise((resolve) => setTimeout(resolve, 250));
    result = await teamApi.get<ConversationCommandResult>(`/team/v1/chats/${chatId}/commands/${result.command_id}`);
  }
  if (result.error || ['failed', 'rejected', 'cancelled'].includes(result.status)) throw new Error(typeof result.error === 'string' ? result.error : JSON.stringify(result.error ?? result.status));
  return result;
}

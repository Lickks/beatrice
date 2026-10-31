import { useCallback, useEffect, useRef, useState } from 'react';
import { AskUserQuestionPrompt } from '@/components/new-chat/AskUserQuestionPrompt';
import { PlanActionCard } from '@/components/new-chat/PlanActionCard';
import type { ComponentProps } from 'react';
import { teamApi, decodeTeamError } from '../api';
import { useTeamEvents } from '../events';
import { ReplyMarkdown } from './ChatRunSteps';
import { conversationCommand } from './conversationCommands';

interface Interaction {
  id: string;
  run_id: string;
  generation: string;
  request_id: string | number;
  kind: string;
  request: Record<string, unknown>;
  status: 'pending' | 'replied';
}
interface Interactions { interactions: Interaction[]; generation: string; revision: number }

export function TeamConversationInteractions({ chatId, engine, onChanged }: { chatId: string; engine?: string; onChanged: () => void }) {
  const [data, setData] = useState<(Interactions & { chatId: string }) | null>(null);
  const lifecycle = useRef({ chatId, sequence: 0, active: true, replying: false });
  if (lifecycle.current.chatId !== chatId) {
    lifecycle.current.active = false;
    lifecycle.current = { chatId, sequence: 0, active: true, replying: false };
  }
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [viewer, setViewer] = useState<'expanded' | 'minimized'>('expanded');
  const [draft, setDraft] = useState<ComponentProps<typeof AskUserQuestionPrompt>['draft']>(null);
  const load = useCallback(async () => {
    const owner = lifecycle.current;
    if (!owner.active || owner.chatId !== chatId || owner.replying) return;
    const sequence = ++owner.sequence;
    const current = () => owner.active && lifecycle.current === owner && owner.sequence === sequence;
    try {
      const result = await teamApi.get<Interactions>(`/team/v1/chats/${chatId}/interactions`);
      if (current()) { setData({ ...result, chatId }); setError(null); }
    } catch (failure) { if (current()) setError(decodeTeamError(failure).message); }
  }, [chatId]);
  useEffect(() => {
    const owner = lifecycle.current;
    owner.active = true;
    setError(null);
    void load();
    return () => { owner.active = false; owner.sequence++; };
  }, [load]);
  useTeamEvents((event) => {
    if (event.type === 'reset' || (event.type === 'connection' && event.state === 'open') || (event.payload?.chat_id === chatId && ['chat:interaction', 'chat:done', 'chat:command_result'].includes(event.type))) void load();
  });
  const pending = data?.chatId === chatId ? data.interactions.find((item) => item.generation === data.generation && item.status === 'pending' && ['ask_user_question', 'plan_review', 'item/tool/requestUserInput'].includes(item.kind)) : undefined;
  const kind = pending?.kind === 'item/tool/requestUserInput' ? 'ask_user_question' : pending?.kind;
  const reply = async (response: unknown) => {
    const owner = lifecycle.current;
    if (!pending || !data || owner.replying) return;
    owner.replying = true;
    owner.sequence++;
    setError(null);
    try {
      await conversationCommand(chatId, { expected_revision: data.revision, type: 'reply', interaction_id: pending.id, response });
      if (!owner.active || lifecycle.current !== owner) return;
      owner.replying = false;
      setData((previous) => previous?.chatId === chatId ? { ...previous, interactions: previous.interactions.map((item) => item.id === pending.id ? { ...item, status: 'replied' } : item) } : previous);
      await load();
      if (owner.active && lifecycle.current === owner) onChanged();
    } catch (failure) { if (owner.active && lifecycle.current === owner) { setError(decodeTeamError(failure).message); setAttempt((previous) => previous + 1); } }
    finally { owner.replying = false; }
  };
  const request = (pending?.request.params ?? pending?.request) as Record<string, unknown> | undefined;
  const input = (request?.input ?? request) as Record<string, unknown> | undefined;
  const questions = (input?.questions ?? []) as ComponentProps<typeof AskUserQuestionPrompt>['pending']['questions'];
  return <div className="mb-2 flex flex-col gap-2">
    {error && <p className="text-13 text-[var(--text-secondary)]">{error}</p>}
    {pending && kind === 'ask_user_question' && <AskUserQuestionPrompt
      key={`${pending.id}:${attempt}`}
      pending={{ requestId: String(pending.request_id), questions }}
      viewerState={viewer} onViewerStateChange={setViewer} draft={draft} onDraftChange={setDraft}
      onAnswer={(_id, answers) => {
        if (engine === 'codex') {
          const native = Object.fromEntries(questions.map((question, index) => {
            const source = (input?.questions as Array<{ id?: string }>)[index];
            const answer = answers[question.question] ?? '';
            let values: string[];
            try { const parsed = JSON.parse(answer); values = Array.isArray(parsed) ? parsed : [answer]; } catch { values = [answer]; }
            return [source.id ?? question.question, { answers: values }];
          }));
          void reply({ answers: native });
        } else void reply({ kind: 'ask_user_question', answers });
      }}
    />}
    {pending && kind === 'plan_review' && <div key={`${pending.id}:${attempt}`}>
      <ReplyMarkdown content={String(input?.plan ?? request?.plan ?? '')} />
      <PlanActionCard requestId={String(pending.request_id)} onRespond={(_id, approved, feedback) => void reply({ kind: 'plan_review', behavior: approved ? 'allow' : 'deny', ...(feedback ? { reason: feedback } : {}) })} onCancel={() => void reply({ kind: 'plan_review', behavior: 'deny', dismissed: true })} />
    </div>}
  </div>;
}

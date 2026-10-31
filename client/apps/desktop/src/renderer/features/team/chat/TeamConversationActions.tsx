import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Copy, CornerUpLeft, GitFork, Pencil } from 'lucide-react';
import type { TeamConversationAnchor } from '../../../../shared/teamConversation';
import { decodeTeamError } from '../api';
import { conversationCommand } from './conversationCommands';

export function TeamConversationActions({ chatId, anchor, role, revision, content, onChanged, onFork }: {
  chatId: string;
  role: 'user' | 'assistant' | 'error';
  anchor: TeamConversationAnchor;
  revision: number;
  content: string;
  onChanged: () => void;
  onFork: (chatId: string) => void;
}) {
  const { t } = useTranslation();
  const confirmDialog = useOptionalConfirmDialog();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(content);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canEdit = anchor.kind === 'user' && role === 'user' && Boolean(anchor.sessionId && (anchor.engine === 'claude' ? anchor.userUuid : anchor.turnId || anchor.threadStart));
  const canRestore = Boolean(anchor.sessionId && (anchor.engine === 'claude' ? anchor.assistantUuid : anchor.turnId || anchor.threadStart));
  const command = async (type: 'edit_resend' | 'rollback' | 'fork') => {
    if (type === 'edit_resend' ? !canEdit : !canRestore) return;
    if (type === 'rollback' && !(await confirmDialog?.confirm({ title: t('chat.rewind.dialog.title'), description: t('chat.rewind.dialog.summaryRunning'), confirmText: t('chat.messageActionBar.rewind'), cancelText: t('chat.rewind.dialog.cancel'), confirmVariant: 'destructive' }))) return;
    setBusy(true);
    setError(null);
    try {
      const result = await conversationCommand(chatId, {
        expected_revision: revision, type,
        anchor: { kind: anchor.kind, session_id: anchor.sessionId, user_uuid: anchor.userUuid, assistant_uuid: anchor.assistantUuid, turn_id: anchor.turnId, thread_start: anchor.threadStart, seq: anchor.seq, run_id: anchor.runId },
        ...(type === 'edit_resend' ? { text } : {}),
      });
      if (result.result?.target_chat_id) onFork(result.result.target_chat_id);
      setEditing(false);
      onChanged();
    } catch (failure) { setError(decodeTeamError(failure).message); }
    finally { setBusy(false); }
  };
  return <div className="flex flex-col gap-2">
    <div className="flex items-center gap-2 text-[var(--text-tertiary)]">
      <button type="button" aria-label={t('chat.messageActionBar.copy')} onClick={() => void navigator.clipboard.writeText(content)}><Copy size={13} /></button>
      {canEdit ? <button type="button" disabled={busy} aria-label={t('chat.messageActionBar.edit')} onClick={() => setEditing(!editing)}><Pencil size={13} /></button> : null}
      {canRestore && <><button type="button" disabled={busy} aria-label={t('chat.messageActionBar.rewind')} onClick={() => void command('rollback')}><CornerUpLeft size={13} /></button>
      <button type="button" disabled={busy} aria-label={t('chat.messageActionBar.fork')} onClick={() => void command('fork')}><GitFork size={13} /></button></>}
    </div>
    {editing && canEdit && <form onSubmit={(event) => { event.preventDefault(); void command('edit_resend'); }}><textarea className="w-full rounded-md border border-[var(--border-default)] bg-[var(--surface-elevated)] p-2" value={text} onChange={(event) => setText(event.target.value)} /><button type="submit" disabled={busy || !text.trim()}>{t('newChat.sendButton.send')}</button></form>}
    {error && <p role="alert" className="text-13 text-[var(--text-secondary)]">{error}</p>}
  </div>;
}

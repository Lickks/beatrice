/**
 * AI 起草的对话栏（照 Multica Agent Builder 的左栏）：接着和 AI 聊，它每轮只改它认为该改的几项，右边表单实时变；
 * 表单里手改过的内容下一句会一起带给它。「丢弃草稿」删掉这段对话和草稿。
 */
import { Send, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/input';
import { cn } from '@/lib/utils';

import type { DraftMessage } from './types';

export function DraftChat({
  messages,
  sending,
  error,
  onSend,
  onDiscard,
}: {
  messages: DraftMessage[];
  sending: boolean;
  /** 上一句发送失败的原因；输入框里的字没清，改改可以重发 */
  error: string;
  /** 发送成功才清空输入框：返回 false 表示失败，保留原文 */
  onSend: (text: string) => Promise<boolean>;
  onDiscard: () => void;
}) {
  const { t } = useTranslation('teamEmployees');
  const [text, setText] = useState('');
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => end.current?.scrollIntoView?.({ block: 'end' }), [messages.length, sending]);

  const send = async () => {
    const value = text.trim();
    if (!value || sending) return;
    if (await onSend(value)) setText('');
  };

  return (
    <aside
      aria-label={t('create.chat.title')}
      className="flex h-full min-h-0 w-[340px] shrink-0 flex-col border-r border-[var(--settings-theme-card-border)]"
    >
      <div className="flex shrink-0 items-center gap-2 px-4 py-3">
        <span className="min-w-0 flex-1 truncate text-14 font-semibold text-[var(--settings-section-title)]">{t('create.chat.title')}</span>
        <Button variant="secondary" tone="quiet" size="xs" onClick={onDiscard} disabled={sending}>
          <Trash2 size={13} />
          {t('create.chat.discard')}
        </Button>
      </div>
      <div className="min-h-0 flex-1 space-y-3 overflow-auto px-4 pb-3" role="log" aria-live="polite">
        {messages.map((m, i) => (
          <p
            key={i}
            className={cn(
              'whitespace-pre-wrap break-words rounded-lg px-3 py-2 text-13 leading-relaxed',
              m.role === 'user'
                ? 'ml-8 bg-[var(--surface-chip)] text-[var(--text-primary)]'
                : 'mr-8 border border-[var(--settings-theme-card-border)] text-[var(--text-primary)]',
            )}
          >
            {m.text}
          </p>
        ))}
        {sending && <p className="text-12 text-[var(--text-secondary)]">{t('create.chat.thinking')}</p>}
        <div ref={end} />
      </div>
      <div className="shrink-0 space-y-2 border-t border-[var(--settings-theme-card-border)] p-3">
        {error && (
          <p role="alert" className="text-12 text-[var(--error-fg)]">
            {error}
          </p>
        )}
        <Textarea
          value={text}
          onChange={setText}
          rows={3}
          maxLength={2000}
          aria-label={t('create.chat.input')}
          placeholder={t('create.chat.placeholder')}
          disabled={sending}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <Button
          variant="secondary"
          size="md"
          compact
          className="w-full"
          onClick={() => void send()}
          disabled={!text.trim() || sending}
          loading={sending}
        >
          <Send size={13} />
          {t('create.chat.send')}
        </Button>
      </div>
    </aside>
  );
}

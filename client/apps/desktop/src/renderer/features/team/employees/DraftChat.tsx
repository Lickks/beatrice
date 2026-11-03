/**
 * AI 起草的对话栏（照 Multica Agent Builder 的左栏）：新建数字员工时一直在，右边是表单。
 * 还没有对话时，发出第一句就生成第一版草稿；之后接着和 AI 聊，它每轮只改它认为该改的几项，右边表单实时变；
 * 表单里手改过的内容下一句会一起带给它。「丢弃草稿」删掉这段对话和草稿，只在已经开出对话后才有。
 * 发出去的话先显示在对话里，等待时写已用秒数；等的时候发送变「停止」，停了或失败，那句话回到输入框。
 * 还没有对话时，上面放 prelude（没建完的草稿），再给三条示例，点一下就发。
 */
import { Send, Square, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/input';
import { cn } from '@/lib/utils';

import { DraftExamples, useElapsedSeconds } from './DraftExamples';
import type { DraftMessage } from './types';

export function DraftChat({
  messages,
  sending,
  pending,
  error,
  onSend,
  onStop,
  onDiscard,
  prelude,
}: {
  messages: DraftMessage[];
  sending: boolean;
  /** 正在等回复的那句话（还没进对话记录，先显示出来） */
  pending: string;
  /** 上一句发送失败的原因；输入框里的字没清，改改可以重发 */
  error: string;
  /** 返回 false 表示失败或被停止：那句话放回输入框 */
  onSend: (text: string) => Promise<boolean>;
  onStop: () => void;
  /** 没有对话时不给（没有可丢的） */
  onDiscard?: () => void;
  /** 没有对话时放在示例上面 */
  prelude?: ReactNode;
}) {
  const { t } = useTranslation('teamEmployees');
  const [text, setText] = useState('');
  const end = useRef<HTMLDivElement>(null);
  const elapsed = useElapsedSeconds(sending);
  useEffect(() => end.current?.scrollIntoView?.({ block: 'end' }), [messages.length, sending]);

  const send = async (example?: string) => {
    const value = (example ?? text).trim();
    if (!value || sending) return;
    if (example === undefined) setText('');
    // 等的时候又敲了新的就不覆盖
    if (!(await onSend(value))) setText((current) => current || value);
  };

  return (
    <aside
      aria-label={t('create.chat.title')}
      className="flex h-full min-h-0 w-[340px] shrink-0 flex-col border-r border-[var(--settings-theme-card-border)]"
    >
      <div className="flex shrink-0 items-center gap-2 px-4 py-3">
        <span className="min-w-0 flex-1 truncate text-14 font-semibold text-[var(--settings-section-title)]">
          {messages.length ? t('create.chat.title') : t('create.ai')}
        </span>
        {onDiscard && (
          <Button variant="secondary" tone="quiet" size="xs" onClick={onDiscard} disabled={sending}>
            <Trash2 size={13} />
            {t('create.chat.discard')}
          </Button>
        )}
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
        {messages.length === 0 && !sending && (
          <>
            {prelude}
            <DraftExamples onPick={(example) => void send(example)} />
          </>
        )}
        {sending && pending && (
          <p className="ml-8 whitespace-pre-wrap break-words rounded-lg bg-[var(--surface-chip)] px-3 py-2 text-13 leading-relaxed text-[var(--text-primary)]">
            {pending}
          </p>
        )}
        {sending && (
          <p className="text-12 text-[var(--text-secondary)]">
            {t('create.chat.thinking')}
            {elapsed > 0 && ` ${t('create.elapsed', { seconds: elapsed })}`}
          </p>
        )}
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
          placeholder={messages.length ? t('create.chat.placeholder') : t('create.aiPlaceholder')}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
        />
        {sending ? (
          <Button variant="secondary" size="md" compact className="w-full" onClick={onStop}>
            <Square size={13} />
            {t('create.stop')}
          </Button>
        ) : (
          <Button variant="secondary" size="md" compact className="w-full" onClick={() => void send()} disabled={!text.trim()}>
            <Send size={13} />
            {t('create.chat.send')}
          </Button>
        )}
      </div>
    </aside>
  );
}

/**
 * 讨论底部的回复框（照 Multica ReplyInput + useLazyEditor）：回复框常驻，但没人碰它时只画一个外观一样的静态壳
 * （占位字 + 回形针 + 发送的样子），点进去 / 聚焦敲字 / 点评论上的「回复」图标 / 加批注 / 已有草稿时才挂真正的评论框。
 * 长讨论里每条串都挂一个编辑器开销大；壳里的回形针和发送只是摆样子（aria-hidden + inert），不暴露成按钮。
 * 在壳上直接敲字：这一个字符带进挂好的评论框，不丢。
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { SendButton } from '@/components/new-chat/SendButton';

import { draftKeys, useCommentDraft } from '../../comments/drafts';
import { AttachmentDraft } from '../attachments';
import type { TeamComment, TeamIssue, TeamRun } from '../types';
import { CommentComposer } from './CommentComposer';

const noop = () => {};
const NO_UPLOADS = { busy: false, error: null };

export function LazyReplyComposer({
  issue,
  runs,
  parentId,
  focusToken,
  canReplyTo,
  onSent,
}: {
  issue: TeamIssue;
  runs: TeamRun[];
  parentId: string;
  /** 变大就唤醒并把光标送进去（点评论上的「回复」图标、加批注） */
  focusToken: number;
  canReplyTo?: (commentId: string) => boolean;
  onSent?: (comment: TeamComment) => void;
}) {
  const { t } = useTranslation('teamIssues');
  const draft = useCommentDraft(draftKeys.reply(issue.space_id, issue.id, parentId));
  const hasDraft = Boolean(draft.content.trim() || draft.annotations.length || draft.attachments.length);
  // 醒过就不再收回壳（发送后的触发结果还在评论框里）
  const [woken, setWoken] = useState<{ focus: boolean; typed?: string } | null>(null);
  if (!woken && (hasDraft || focusToken)) setWoken({ focus: focusToken > 0 });
  if (woken) {
    return (
      <CommentComposer
        issue={issue}
        runs={runs}
        parentId={parentId}
        typed={woken.typed}
        // 自己点进来的也要聚焦：挂载和聚焦在同一次点击的提交里完成，之后敲的字直接进编辑器
        focusToken={focusToken + (woken.focus ? 1 : 0)}
        canReplyTo={canReplyTo}
        onSent={onSent}
      />
    );
  }
  const label = t('comment.replyPlaceholder');
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={label}
      data-reply-shell
      className="relative cursor-text rounded-[12px] border border-[var(--chat-input-border)] bg-[var(--chat-input-bg)] transition-colors focus-within:border-[var(--chat-input-border-focus)]"
      onClick={() => setWoken({ focus: true })}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          setWoken({ focus: true });
        } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.preventDefault();
          setWoken({ focus: true, typed: e.key });
        }
      }}
    >
      <div className="min-h-[72px] p-3 text-sm text-[var(--text-tertiary)]">{label}</div>
      <div aria-hidden inert className="flex items-center gap-2 px-2 pb-2">
        <AttachmentDraft value={[]} onChange={noop} uploads={NO_UPLOADS} onPick={noop} />
        <span className="flex-1" />
        <SendButton disabled onClick={noop} />
      </div>
    </div>
  );
}

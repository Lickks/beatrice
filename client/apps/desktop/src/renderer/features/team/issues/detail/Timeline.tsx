/**
 * 任务时间线：动态（一句话）与评论线程按时间排列。
 * 线程：回复、解决 / 重开、把回复设为结论（一条讨论一个结论）、表情、编辑删除、墓碑「评论已删除」、附件卡片。
 * 已解决的线程折叠成「首条 + 结论」，可展开。
 */
import { CheckCircle2, ChevronDown, ChevronRight, MessageSquareReply, MoreHorizontal, SmilePlus, Star } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../../api';
import { AttachmentCards } from '../attachments';
import { useIssueCatalog } from '../catalog';
import { TeamMarkdown } from '../mentions';
import { ActorAvatar, useStatusLabel } from '../pickers';
import type { ActivityEntry, TeamComment, TeamIssue, TeamReaction, TeamRun, TeamSupplement, TimelineEntry } from '../types';
import { CommentComposer } from './CommentComposer';

export const QUICK_EMOJI = ['👍', '❤️', '🎉', '😄', '👀', '🚀'];

type CommentEntry = Extract<TimelineEntry, { type: 'comment' }>;

function timeLabel(iso: string, locale?: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

// ---------------------------------------------------------------------------
// 动态
// ---------------------------------------------------------------------------

export function useActivitySentence(): (entry: ActivityEntry) => string {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const statusLabel = useStatusLabel();
  const actor = (type: string, id: string) => (type === 'system' ? t('activity.system') : catalog.actorName(type, id) || t('activity.someone'));
  return (e) => {
    const d = e.details as Record<string, string | null | undefined>;
    const who = actor(e.actor_type, e.actor_id);
    const val = (v: string | null | undefined) => v || t('activity.empty');
    switch (e.action) {
      case 'created':
        return t('activity.created', { who });
      case 'status_changed':
        return t('activity.status', {
          who,
          from: statusLabel(catalog.status(d.from ?? ''), d.from ?? ''),
          to: statusLabel(catalog.status(d.to ?? ''), d.to ?? ''),
        });
      case 'priority_changed':
        return t('activity.priority', { who, from: t(`priority.${d.from}`), to: t(`priority.${d.to}`) });
      case 'assignee_changed':
        return d.to_id
          ? t('activity.assignee', { who, to: catalog.actorName(d.to_type, d.to_id) || t('activity.someone') })
          : t('activity.unassigned', { who });
      case 'title_changed':
        return t('activity.title', { who, to: val(d.to) });
      case 'description_updated':
        return t('activity.description', { who });
      case 'start_date_changed':
        return t('activity.startDate', { who, to: val(d.to) });
      case 'due_date_changed':
        return t('activity.dueDate', { who, to: val(d.to) });
      case 'project_changed':
        return t('activity.project', { who, to: catalog.projects.find((p) => p.id === d.to)?.title ?? val(d.to && '…') });
      case 'parent_changed':
        return d.to ? t('activity.parent', { who }) : t('activity.parentRemoved', { who });
      case 'run_cancelled':
        return t('activity.runCancelled', { who, employee: catalog.actorName('employee', d.employee_id) || t('activity.someone') });
      default:
        return t('activity.other', { who, action: e.action });
    }
  };
}

function ActivityLine({ entry }: { entry: ActivityEntry }) {
  const { i18n } = useTranslation('teamIssues');
  const sentence = useActivitySentence();
  return (
    <div className="flex items-center gap-2 py-1 pl-1 text-xs text-[var(--text-secondary)]" data-activity={entry.action}>
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--text-tertiary)]" aria-hidden />
      <span className="min-w-0 flex-1">{sentence(entry)}</span>
      <span className="shrink-0 text-[var(--text-tertiary)]">{timeLabel(entry.created_at, i18n.language)}</span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 评论
// ---------------------------------------------------------------------------

function Reactions({
  reactions,
  meId,
  onToggle,
}: {
  reactions: TeamReaction[];
  meId?: string;
  onToggle: (emoji: string, mine: boolean) => void;
}) {
  const catalog = useIssueCatalog();
  const groups = new Map<string, TeamReaction[]>();
  for (const r of reactions) groups.set(r.emoji, [...(groups.get(r.emoji) ?? []), r]);
  if (!groups.size) return null;
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      {[...groups].map(([emoji, list]) => {
        const mine = list.some((r) => r.actor_type === 'member' && r.actor_id === meId);
        return (
          <button
            key={emoji}
            type="button"
            aria-pressed={mine}
            title={list.map((r) => catalog.actorName(r.actor_type, r.actor_id)).join(', ')}
            className={cn(
              'flex h-6 items-center gap-1 rounded-full border px-2 text-xs',
              mine ? 'border-[var(--accent-cta-bg)] bg-[var(--surface-chip)]' : 'border-[var(--border-default)]',
            )}
            onClick={() => onToggle(emoji, mine)}
          >
            <span>{emoji}</span>
            <span>{list.length}</span>
          </button>
        );
      })}
    </div>
  );
}

export function EmojiPicker({ onPick, trigger }: { onPick: (emoji: string) => void; trigger: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent className="z-[10001] flex w-auto gap-1 p-1">
        {QUICK_EMOJI.map((e) => (
          <button
            key={e}
            type="button"
            className="h-7 w-7 rounded-md text-base hover:bg-[var(--surface-hover)]"
            onClick={() => {
              onPick(e);
              setOpen(false);
            }}
          >
            {e}
          </button>
        ))}
      </PopoverContent>
    </Popover>
  );
}

const SUPPLEMENT_TONE: Record<TeamSupplement['status'], string> = {
  pending: 'text-[var(--text-tertiary)]',
  delivering: 'text-[var(--text-tertiary)]',
  delivered: 'text-[var(--text-secondary)]',
  failed: 'text-[var(--error-fg)]',
};

function CommentCard({
  comment,
  root,
  supplement,
  onReply,
  onChanged,
}: {
  comment: TeamComment;
  root: TeamComment;
  supplement?: TeamSupplement;
  onReply?: () => void;
  onChanged: () => void;
}) {
  const { t, i18n } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const dialog = useOptionalConfirmDialog();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(comment.content);
  const [error, setError] = useState<string | null>(null);
  const me = catalog.me;
  const isMine = comment.author_type === 'member' && comment.author_id === me?.user_id;
  const isAdmin = me?.role === 'owner' || me?.role === 'admin';
  const canEdit = isMine || (isAdmin && comment.author_type !== 'employee');
  const canDelete = isMine || isAdmin;
  const isRoot = comment.id === root.id;
  const isConclusion = root.conclusion_comment_id === comment.id;
  const name = comment.author_type === 'system' ? t('activity.system') : catalog.actorName(comment.author_type, comment.author_id);

  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      setError(null);
      onChanged();
    } catch (e) {
      setError(decodeTeamError(e).message);
    }
  };
  const react = (emoji: string, mine: boolean) =>
    act(() =>
      mine
        ? teamApi.del(`/team/v1/comments/${comment.id}/reactions`, { emoji })
        : teamApi.post(`/team/v1/comments/${comment.id}/reactions`, { emoji }),
    );

  if (comment.deleted_at) {
    return (
      <div className="py-1.5 text-sm italic text-[var(--text-tertiary)]" data-comment-id={comment.id} data-deleted>
        {t('comment.deleted')}
      </div>
    );
  }
  return (
    <div className="group py-1.5" data-comment-id={comment.id}>
      <div className="flex items-center gap-2 text-xs">
        <ActorAvatar name={name} type={comment.author_type} className="h-5 w-5" />
        <span className="font-medium text-[var(--text-primary)]">{name}</span>
        {comment.type === 'progress_update' && (
          <span className="rounded bg-[var(--surface-chip)] px-1 text-[var(--text-secondary)]">{t('comment.progress')}</span>
        )}
        {isConclusion && (
          <span className="flex items-center gap-0.5 text-[var(--text-secondary)]">
            <Star className="h-3 w-3" />
            {t('comment.conclusion')}
          </span>
        )}
        <span className="text-[var(--text-tertiary)]">{timeLabel(comment.created_at, i18n.language)}</span>
        {comment.updated_at !== comment.created_at && comment.revision > 1 && (
          <span className="text-[var(--text-tertiary)]">{t('comment.edited')}</span>
        )}
        <span className="flex-1" />
        <span className="flex items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
          {onReply && (
            <button type="button" aria-label={t('comment.reply')} title={t('comment.reply')} className="rounded p-1 hover:bg-[var(--surface-hover)]" onClick={onReply}>
              <MessageSquareReply className="h-3.5 w-3.5" />
            </button>
          )}
          <EmojiPicker
            onPick={(e) => void react(e, comment.reactions.some((r) => r.emoji === e && r.actor_id === me?.user_id))}
            trigger={
              <button type="button" aria-label={t('comment.react')} className="rounded p-1 hover:bg-[var(--surface-hover)]">
                <SmilePlus className="h-3.5 w-3.5" />
              </button>
            }
          />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" aria-label={t('comment.more')} className="rounded p-1 hover:bg-[var(--surface-hover)]">
                <MoreHorizontal className="h-3.5 w-3.5" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="z-[10001]">
              {isRoot ? (
                root.resolved_at ? (
                  <DropdownMenuItem onSelect={() => void act(() => teamApi.del(`/team/v1/comments/${root.id}/resolve`))}>
                    {t('comment.reopen')}
                  </DropdownMenuItem>
                ) : (
                  <DropdownMenuItem onSelect={() => void act(() => teamApi.post(`/team/v1/comments/${root.id}/resolve`))}>
                    {t('comment.resolve')}
                  </DropdownMenuItem>
                )
              ) : (
                !isConclusion && (
                  <DropdownMenuItem onSelect={() => void act(() => teamApi.post(`/team/v1/comments/${comment.id}/resolve`))}>
                    {t('comment.markConclusion')}
                  </DropdownMenuItem>
                )
              )}
              {canEdit && (
                <DropdownMenuItem
                  onSelect={() => {
                    setDraft(comment.content);
                    setEditing(true);
                  }}
                >
                  {t('action.edit')}
                </DropdownMenuItem>
              )}
              {canDelete && (
                <DropdownMenuItem
                  onSelect={async () => {
                    const ok = dialog
                      ? await dialog.confirm({
                          title: t('comment.deleteTitle'),
                          description: t('comment.deleteDescription'),
                          confirmText: t('action.delete'),
                          confirmVariant: 'destructive',
                        })
                      : true;
                    if (ok) void act(() => teamApi.del(`/team/v1/comments/${comment.id}`));
                  }}
                >
                  {t('action.delete')}
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </span>
      </div>
      <div className="pl-7">
        {editing ? (
          <div className="mt-1 flex flex-col gap-1">
            <textarea
              aria-label={t('action.edit')}
              className="min-h-[80px] w-full rounded-md border border-[var(--border-default)] bg-transparent p-2 text-sm outline-none"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
            />
            <div className="flex justify-end gap-1">
              <button type="button" className="h-7 rounded-md px-2 text-xs hover:bg-[var(--surface-hover)]" onClick={() => setEditing(false)}>
                {t('action.cancel')}
              </button>
              <button
                type="button"
                className="h-7 rounded-md bg-[var(--accent-cta-bg)] px-2 text-xs text-[var(--accent-pure-cta-fg)]"
                disabled={!draft.trim()}
                onClick={() =>
                  void act(async () => {
                    await teamApi.patch(`/team/v1/comments/${comment.id}`, { content: draft, expected_revision: comment.revision });
                    setEditing(false);
                  })
                }
              >
                {t('action.save')}
              </button>
            </div>
          </div>
        ) : (
          <TeamMarkdown content={comment.content} />
        )}
        <AttachmentCards attachments={comment.attachments} />
        <Reactions reactions={comment.reactions} meId={me?.user_id} onToggle={(e, mine) => void react(e, mine)} />
        {supplement && (
          <div className={cn('mt-1 text-xs', SUPPLEMENT_TONE[supplement.status])} data-supplement={supplement.status}>
            {t(`steer.status.${supplement.status}`)}
            {supplement.failure_reason ? `：${supplement.failure_reason}` : ''}
          </div>
        )}
        {error && <div className="mt-1 text-xs text-[var(--error-fg)]">{error}</div>}
      </div>
    </div>
  );
}

function Thread({
  root,
  replies,
  issue,
  runs,
  supplements,
  onChanged,
}: {
  root: TeamComment;
  replies: TeamComment[];
  issue: TeamIssue;
  runs: TeamRun[];
  supplements: Record<string, TeamSupplement>;
  onChanged: () => void;
}) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const [expanded, setExpanded] = useState(false);
  const [replying, setReplying] = useState(false);
  const resolved = Boolean(root.resolved_at);
  const conclusion = replies.find((r) => r.id === root.conclusion_comment_id);
  const shown = resolved && !expanded ? (conclusion ? [conclusion] : []) : replies;
  const hidden = replies.length - shown.length;
  const card = (c: TeamComment) => (
    <CommentCard
      key={c.id}
      comment={c}
      root={root}
      supplement={supplements[c.id]}
      onReply={() => setReplying(true)}
      onChanged={onChanged}
    />
  );
  return (
    <article
      className={cn('my-2 rounded-lg border border-[var(--border-default)] px-3 py-1', resolved && 'bg-[var(--surface-hover-soft)]')}
      data-thread={root.id}
      data-resolved={resolved || undefined}
    >
      {resolved && (
        <div className="flex items-center gap-1 pt-1 text-xs text-[var(--text-secondary)]">
          <CheckCircle2 className="h-3.5 w-3.5" />
          {t('comment.resolvedBy', { who: catalog.actorName(root.resolved_by_type, root.resolved_by_id) || t('activity.someone') })}
        </div>
      )}
      {card(root)}
      {replies.length > 0 && <div className="ml-7 border-l border-[var(--border-default)] pl-3">{shown.map(card)}</div>}
      {hidden > 0 && (
        <button
          type="button"
          className="ml-7 flex items-center gap-1 py-1 text-xs text-[var(--text-secondary)] hover:underline"
          onClick={() => setExpanded(true)}
        >
          <ChevronRight className="h-3 w-3" />
          {t('comment.showReplies', { count: hidden })}
        </button>
      )}
      {resolved && expanded && (
        <button type="button" className="ml-7 flex items-center gap-1 py-1 text-xs text-[var(--text-secondary)] hover:underline" onClick={() => setExpanded(false)}>
          <ChevronDown className="h-3 w-3" />
          {t('comment.collapse')}
        </button>
      )}
      {replying ? (
        <div className="ml-7 pb-2">
          <CommentComposer
            issue={issue}
            runs={runs}
            parentId={root.id}
            autoFocus
            onSent={() => {
              setReplying(false);
              onChanged();
            }}
            onCancel={() => setReplying(false)}
          />
        </div>
      ) : (
        !root.deleted_at && (
          <button
            type="button"
            className="ml-7 py-1 text-xs text-[var(--text-tertiary)] hover:text-[var(--text-secondary)]"
            onClick={() => setReplying(true)}
          >
            {t('comment.replyPlaceholder')}
          </button>
        )
      )}
    </article>
  );
}

export function Timeline({
  issue,
  entries,
  runs,
  supplements,
  onChanged,
}: {
  issue: TeamIssue;
  entries: TimelineEntry[];
  runs: TeamRun[];
  supplements: Record<string, TeamSupplement>;
  onChanged: () => void;
}) {
  const comments = entries.filter((e): e is CommentEntry => e.type === 'comment');
  const replies = new Map<string, TeamComment[]>();
  for (const c of comments) {
    if (c.id !== c.thread_root_id) replies.set(c.thread_root_id, [...(replies.get(c.thread_root_id) ?? []), c]);
  }
  return (
    <div role="feed">
      {entries.map((e) => {
        if (e.type === 'activity') return <ActivityLine key={e.id} entry={e} />;
        if (e.id !== e.thread_root_id) return null;
        return (
          <Thread
            key={e.id}
            root={e}
            replies={replies.get(e.id) ?? []}
            issue={issue}
            runs={runs}
            supplements={supplements}
            onChanged={onChanged}
          />
        );
      })}
    </div>
  );
}

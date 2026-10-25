/**
 * 评论框：Markdown、@ 提及弹层（成员 / 数字员工 / 小队 / 任务 / @all，插入结构化提及）、附件、
 * `/note` 开头不触发；输入框下方是触发预览（哪些数字员工会开始工作，可取消勾选 → suppress_employee_ids），
 * 有数字员工正在这个任务上运行、且这条评论会路由给它时，提供「织进当前这一轮」（steer_run_ids）。
 * 发送后显示每个目标的触发结果（trigger_outcomes）。
 * `/` 菜单列出快捷操作，选中把渲染好的请求放进草稿（不直接发出）。
 * 输入框是富文本编辑器（comments/CommentEditor，照 Multica）：提及是整块的 chip，发送时是结构化链接，任务 chip 可点开任务。
 * 草稿（正文 + 批注）存本机，刷新可恢复；有批注时上方显示批注计数，发送时拼成引用 + 意见 + 整体回复。
 */
import { AtSign, Check, Zap } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { SendButton } from '@/components/new-chat/SendButton';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../../api';
import { composeAnnotatedReply, hasReplyIntent } from '../../comments/annotations';
import { commentDrafts, draftKeys, useCommentDraft } from '../../comments/drafts';
import { CommentEditor, type CommentEditorHandle, type ComposerTrigger } from '../../comments/CommentEditor';
import { ReplyAnnotations } from '../../comments/ReplyAnnotations';
import { useQuickActionSlash } from '../../quick-actions/useQuickActionSlash';
import { recentIssues } from '../../search/recentIssues';
import { AttachmentDraft, type UploadedBlob } from '../attachments';
import { useIssueCatalog } from '../catalog';
import { isNote, mentionMarkdown, type MentionKind } from '../mentions';
import { ActorAvatar, squadBlocked } from '../pickers';
import type { TeamComment, TeamIssue, TeamRun, TriggerOutcome } from '../types';

interface PreviewEmployee {
  id: string;
  name: string;
  source: string;
  reason: string;
}
interface Preview {
  employees: PreviewEmployee[];
  blocked: { target_type: string; target_id: string; reason_code: string }[];
}

interface MentionOption {
  kind: MentionKind;
  id: string;
  label: string;
  hint?: string;
}

/** 把正文里的纯文本任务编号（如 ABC-12）换成任务提及；已在链接里的不动。 */
export async function linkIssueRefs(content: string, prefix: string, spaceId: string): Promise<string> {
  if (!prefix) return content;
  const re = new RegExp(`(^|[^\\w\\[/-])(${prefix}-(\\d+))(?![\\w\\]])`, 'g');
  const refs = [...new Set([...content.matchAll(re)].map((m) => m[2]))];
  if (!refs.length) return content;
  const ids = new Map<string, string>();
  await Promise.all(
    refs.map(async (ref) => {
      try {
        const res = await teamApi.get<{ issues: TeamIssue[] }>(
          `/team/v1/spaces/${spaceId}/issues?q=${encodeURIComponent(ref)}&limit=5`,
        );
        const hit = res.issues?.find((i) => i.identifier === ref);
        if (hit) ids.set(ref, hit.id);
      } catch {
        // 查不到就保持纯文本
      }
    }),
  );
  return content.replace(re, (all, lead: string, ref: string) =>
    ids.has(ref) ? `${lead}${mentionMarkdown('issue', ids.get(ref) as string, ref)}` : all,
  );
}

export function CommentComposer({
  issue,
  runs,
  parentId,
  autoFocus,
  onSent,
  onCancel,
  canReplyTo,
}: {
  issue: TeamIssue;
  runs: TeamRun[];
  /** 讨论根；草稿按它分键，批注可以把实际回复目标定到讨论里的某条回复 */
  parentId?: string;
  autoFocus?: boolean;
  onSent?: (comment: TeamComment) => void;
  onCancel?: () => void;
  canReplyTo?: (commentId: string) => boolean;
}) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const editor = useRef<CommentEditorHandle>(null);
  const draftKey = parentId ? draftKeys.reply(issue.space_id, issue.id, parentId) : draftKeys.new(issue.space_id, issue.id);
  const draft = useCommentDraft(draftKey);
  const [initial] = useState(() => commentDrafts.get(draftKey).content);
  const [markdown, setMarkdown] = useState(initial);
  const annotations = draft.annotations;
  const replyParent = draft.replyTarget?.commentId ?? parentId;
  const targetGone = Boolean(draft.replyTarget && canReplyTo && !canReplyTo(draft.replyTarget.commentId));
  const [files, setFiles] = useState<UploadedBlob[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcomes, setOutcomes] = useState<TriggerOutcome[] | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewOff, setPreviewOff] = useState(false);
  const [suppressed, setSuppressed] = useState<Set<string>>(new Set());
  const [steer, setSteer] = useState(true);
  const [trigger, setTrigger] = useState<ComposerTrigger | null>(null);
  const [active, setActive] = useState(0);
  const [issueHits, setIssueHits] = useState<TeamIssue[]>([]);
  const quick = useQuickActionSlash(issue.space_id, issue.id);
  const mention = trigger?.char === '@' ? trigger : null;
  const slashAt = trigger?.char === '/' ? trigger : null;
  const slashItems = slashAt ? quick.candidates(slashAt.query) : [];
  const prefix = issue.identifier.split('-')[0] ?? '';

  useEffect(() => commentDrafts.setContent(draftKey, markdown), [draftKey, markdown]);

  // 触发预览（第 9 项；接口没上线时整块不显示）
  useEffect(() => {
    if (previewOff) return;
    const body = composeAnnotatedReply(markdown, annotations);
    if (!body.trim() || isNote(body)) {
      setPreview(null);
      return;
    }
    const h = setTimeout(() => {
      teamApi
        .post<Preview>(`/team/v1/issues/${issue.id}/comments/trigger-preview`, { content: body, parent_id: replyParent ?? null })
        .then(setPreview)
        .catch((e) => {
          if (decodeTeamError(e).status === 404) setPreviewOff(true);
        });
    }, 350);
    return () => clearTimeout(h);
  }, [markdown, annotations, issue.id, replyParent, previewOff]);

  // @ 弹层里的任务：没输入时列最近看过的，输入了就搜
  useEffect(() => {
    if (!mention) {
      setIssueHits([]);
      return;
    }
    if (!mention.query) {
      setIssueHits(recentIssues(issue.space_id) as TeamIssue[]);
      return;
    }
    const h = setTimeout(() => {
      teamApi
        .get<{ issues: TeamIssue[] }>(`/team/v1/spaces/${issue.space_id}/issues?q=${encodeURIComponent(mention.query)}&limit=5`)
        .then((r) => setIssueHits(r.issues ?? []))
        .catch(() => setIssueHits([]));
    }, 200);
    return () => clearTimeout(h);
  }, [mention, issue.space_id]);

  const options = useMemo<MentionOption[]>(() => {
    if (!mention) return [];
    const q = mention.query.toLowerCase();
    const all: MentionOption[] = [
      ...catalog.members.map((m) => ({ kind: 'member' as const, id: m.user_id, label: m.display_name || m.username })),
      ...catalog.employees
        .filter((e) => !e.archived_at)
        .map((e) => ({ kind: 'employee' as const, id: e.id, label: e.name, hint: e.can_invoke === false ? t('assignee.noAccess') : undefined })),
      ...catalog.squads.map((s) => ({
        kind: 'squad' as const,
        id: s.id,
        label: s.name,
        hint: squadBlocked(catalog.employees, s) ? t('assignee.noAccess') : undefined,
      })),
      { kind: 'all' as const, id: 'all', label: 'all', hint: t('mention.all') },
    ].filter((o) => o.label.toLowerCase().includes(q));
    const issues = issueHits
      .filter((i) => i.id !== issue.id)
      .map((i) => ({ kind: 'issue' as const, id: i.id, label: i.identifier, hint: i.title }));
    // 人和任务都要露出来：任务最多 4 条，其余给成员 / 数字员工 / 小队
    const shownIssues = issues.slice(0, 4);
    return [...all.slice(0, 12 - shownIssues.length), ...shownIssues];
  }, [mention, catalog, issueHits, issue.id, t]);

  const insertMention = (o: MentionOption) => {
    if (!mention) return;
    editor.current?.replace(mention.from, mention.to, `${mentionMarkdown(o.kind, o.id, o.label)} `);
  };

  const onTrigger = (next: ComposerTrigger | null) => {
    setTrigger(next);
    setActive(0);
  };

  const pickQuickAction = async (index: number) => {
    const match = slashAt;
    const action = slashItems[index];
    if (!match || !action) return;
    setTrigger(null);
    const next = await quick.pick(action, '', { query: match.query, from: 0, to: 0 });
    if (next) editor.current?.replace(match.from, match.to, next.text);
  };

  /** 弹层里上下选、Enter / Tab 选中、Esc 关；Ctrl/Cmd+Enter 发送 */
  const onKeyDown = (e: KeyboardEvent): boolean => {
    const items = mention ? options.length : slashAt ? slashItems.length : 0;
    if (items) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : items - 1)) % items);
        return true;
      }
      if ((e.key === 'Enter' && !e.metaKey && !e.ctrlKey) || e.key === 'Tab') {
        if (mention) insertMention(options[active]);
        else void pickQuickAction(active);
        return true;
      }
      if (e.key === 'Escape') {
        setTrigger(null);
        return true;
      }
    }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      void send();
      return true;
    }
    if (e.key === 'Escape' && onCancel) {
      onCancel();
      return true;
    }
    return false;
  };

  const triggered = (preview?.employees ?? []).filter((e) => !suppressed.has(e.id));
  const canSend = hasReplyIntent(markdown, annotations) && !busy && !targetGone;
  /** 正在这个任务上 running、且这条评论会路由给它的运行 → 可以插话 */
  const steerRun = files.length
    ? undefined
    : runs.find((r) => r.status === 'running' && triggered.some((e) => e.id === r.employee_id));

  const send = async () => {
    if (!canSend) return;
    setBusy(true);
    try {
      const body = composeAnnotatedReply(await linkIssueRefs(markdown, prefix, issue.space_id), annotations);
      const comment = await teamApi.post<TeamComment>(`/team/v1/issues/${issue.id}/comments`, {
        content: body,
        parent_id: replyParent ?? null,
        attachment_ids: files.map((f) => f.id),
        suppress_employee_ids: [...suppressed],
        steer_run_ids: steerRun && steer ? [steerRun.id] : [],
      });
      commentDrafts.clear(draftKey);
      editor.current?.clear();
      setMarkdown('');
      setTrigger(null);
      setFiles([]);
      setPreview(null);
      setSuppressed(new Set());
      setOutcomes(comment.trigger_outcomes?.length ? comment.trigger_outcomes : null);
      setError(null);
      onSent?.(comment);
    } catch (e) {
      setError(decodeTeamError(e).message);
    } finally {
      setBusy(false);
    }
  };

  const nameOf = (o: TriggerOutcome) =>
    catalog.actorName(o.target_type === 'squad' ? 'squad' : 'employee', o.target_id) || o.target_id;

  return (
    <div
      // 开壁纸时不再是一块不透明白底：半透明 + 毛玻璃，和正文区的底融在一起（滚到下面的时间线被虚化）
      className="relative rounded-[12px] border border-[var(--chat-input-border)] bg-[var(--chat-input-bg)] transition-colors focus-within:border-[var(--chat-input-border-focus)] [html[data-wallpaper-active=true]_&]:bg-[color-mix(in_srgb,var(--chat-input-bg)_55%,transparent)] [html[data-wallpaper-active=true]_&]:backdrop-blur-md"
      data-comment-draft={draftKey}
    >
      <ReplyAnnotations draftKey={draftKey} annotations={annotations} disabled={busy} />
      <CommentEditor
        ref={editor}
        initial={initial}
        label={parentId ? t('comment.replyPlaceholder') : t('comment.placeholder')}
        autoFocus={autoFocus}
        onChange={(md) => {
          setMarkdown(md);
          setOutcomes(null);
        }}
        onTrigger={onTrigger}
        onKeyDown={onKeyDown}
      />
      {mention && options.length > 0 && (
        <div role="listbox" aria-label={t('mention.label')} className="absolute bottom-full left-2 z-[10001] mb-1 w-80 max-w-[calc(100%-16px)] rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] p-1 shadow-[var(--shadow-menu)]">
          {options.map((o, i) => (
            <button
              key={`${o.kind}:${o.id}`}
              type="button"
              role="option"
              aria-selected={i === active}
              title={o.hint ? `${o.label} · ${o.hint}` : o.label}
              className={cn('flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-sm', i === active && 'bg-[var(--surface-hover)]')}
              onMouseDown={(e) => {
                e.preventDefault();
                insertMention(o);
              }}
            >
              {o.kind === 'all' ? <AtSign className="h-4 w-4" /> : o.kind === 'issue' ? null : <ActorAvatar name={o.label} type={o.kind} />}
              <span className={cn('truncate', o.kind === 'issue' ? 'shrink-0 font-mono text-xs' : 'min-w-0')}>{o.kind === 'issue' ? o.label : `@${o.label}`}</span>
              {o.hint && <span className="ml-auto min-w-0 truncate text-xs text-[var(--text-tertiary)]">{o.hint}</span>}
            </button>
          ))}
        </div>
      )}
      {slashAt && slashItems.length > 0 && (
        <div role="listbox" aria-label={t('quickAction.label')} className="absolute bottom-full left-2 z-[10001] mb-1 w-72 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] p-1 shadow-[var(--shadow-menu)]">
          {slashItems.map((a, i) => (
            <button
              key={a.id}
              type="button"
              role="option"
              aria-selected={i === active}
              className={cn('flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-sm', i === active && 'bg-[var(--surface-hover)]')}
              onMouseDown={(e) => {
                e.preventDefault();
                void pickQuickAction(i);
              }}
            >
              <Zap className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" />
              <span className="truncate">{a.name}</span>
              {a.target_name && <span className="ml-auto truncate text-xs text-[var(--text-tertiary)]">{a.target_name}</span>}
            </button>
          ))}
        </div>
      )}
      {preview && (preview.employees.length > 0 || preview.blocked.length > 0) && (
        <div className="flex flex-wrap items-center gap-1.5 px-3 pb-1 text-xs" aria-label={t('preview.label')}>
          <span className="text-[var(--text-secondary)]">{t('preview.willStart')}</span>
          {preview.employees.map((e) => (
            // 点 chip 切换要不要叫醒它；复选框只留给读屏
            <label
              key={e.id}
              className={cn(
                'flex cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-[var(--focus-ring)]',
                suppressed.has(e.id)
                  ? 'border-dashed border-[var(--border-default)] text-[var(--text-tertiary)] line-through'
                  : 'border-transparent bg-[var(--surface-chip)] text-[var(--text-primary)]',
              )}
              title={e.reason}
            >
              {!suppressed.has(e.id) && <Check className="h-3 w-3" />}
              <input
                type="checkbox"
                className="sr-only"
                checked={!suppressed.has(e.id)}
                onChange={(ev) =>
                  setSuppressed((s) => {
                    const n = new Set(s);
                    if (ev.target.checked) n.delete(e.id);
                    else n.add(e.id);
                    return n;
                  })
                }
              />
              {e.name}
            </label>
          ))}
          {preview.blocked.map((b) => (
            <span key={b.target_id} className="rounded-full px-2 py-0.5 text-[var(--error-fg)]">
              {catalog.actorName(b.target_type === 'squad' ? 'squad' : 'employee', b.target_id) || b.target_id}
              {' · '}
              {t(`outcome.reason.${b.reason_code}`, { defaultValue: b.reason_code })}
            </span>
          ))}
        </div>
      )}
      {steerRun && (
        <label className="flex items-center gap-1.5 px-3 pb-1 text-xs text-[var(--text-secondary)]">
          <input type="checkbox" className="accent-[var(--text-primary)]" checked={steer} onChange={(e) => setSteer(e.target.checked)} />
          {t('steer.option', { name: steerRun.employee_name || catalog.actorName('employee', steerRun.employee_id) })}
        </label>
      )}
      <div className="flex items-center gap-2 px-2 pb-2">
        <AttachmentDraft spaceId={issue.space_id} value={files} onChange={setFiles} />
        {isNote(markdown) && <span className="text-xs text-[var(--text-tertiary)]">{t('comment.noteHint')}</span>}
        <span className="flex-1" />
        {targetGone && <span className="text-xs text-[var(--error-fg)]">{t('annotation.targetDeleted')}</span>}
        {error && <span className="text-xs text-[var(--error-fg)]">{error}</span>}
        {onCancel && (
          <button type="button" className="h-7 rounded-md px-2 text-xs hover:bg-[var(--surface-hover)]" onClick={onCancel}>
            {t('action.cancel')}
          </button>
        )}
        <SendButton ariaLabel={t('comment.send')} disabled={!canSend} onClick={() => void send()} />
      </div>
      {outcomes && (
        <ul className="px-3 pb-2 text-xs" aria-label={t('outcome.label')}>
          {outcomes.map((o) => (
            <li key={`${o.target_type}:${o.target_id}`} className={cn(o.status === 'blocked' && 'text-[var(--error-fg)]')} data-outcome={o.status}>
              {nameOf(o)} · {t(`outcome.status.${o.status}`)}
              {o.status === 'blocked' && ` · ${t(`outcome.reason.${o.reason_code}`, { defaultValue: o.reason_code })}`}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

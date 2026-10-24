/**
 * 评论框：Markdown、@ 提及弹层（成员 / 数字员工 / 小队 / 任务 / @all，插入结构化提及）、附件、
 * `/note` 开头不触发；输入框下方是触发预览（哪些数字员工会开始工作，可取消勾选 → suppress_employee_ids），
 * 有数字员工正在这个任务上运行、且这条评论会路由给它时，提供「织进当前这一轮」（steer_run_ids）。
 * 发送后显示每个目标的触发结果（trigger_outcomes）。
 * `/` 菜单列出快捷操作，选中把渲染好的请求放进草稿（不直接发出）。
 * 提及在输入框里显示成 chip（comments/mentionText：框里是 `@名字`，发送时换回结构化链接），任务 chip 可点开任务。
 * 草稿（正文 + 批注）存本机，刷新可恢复；有批注时上方显示批注计数，发送时拼成引用 + 意见 + 整体回复。
 */
import { AtSign, Send, Zap } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../../api';
import { composeAnnotatedReply, hasReplyIntent } from '../../comments/annotations';
import { commentDrafts, draftKeys, useCommentDraft } from '../../comments/drafts';
import { MentionChip } from '../../comments/MentionChip';
import { fromMarkdown, MENTION_TEST_RE, splitMentions, toMarkdown, tokenText, type MentionToken } from '../../comments/mentionText';
import { ReplyAnnotations } from '../../comments/ReplyAnnotations';
import { useQuickActionSlash, type SlashMatch } from '../../quick-actions/useQuickActionSlash';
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

const COMPOSER_TEXT = 'block min-h-[72px] w-full resize-y whitespace-pre-wrap break-words bg-transparent p-3 text-sm outline-none [scrollbar-gutter:stable]';
const CHIP_BG = 'rounded-sm bg-[color-mix(in_srgb,var(--accent-cta-bg)_18%,transparent)]';

/** 光标前的 `@词`；返回 [起点, 查询词] */
export function mentionQueryAt(text: string, caret: number): [number, string] | null {
  const m = /(^|\s)@([^\s@\]]*)$/.exec(text.slice(0, caret));
  return m ? [caret - m[2].length - 1, m[2]] : null;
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
  const box = useRef<HTMLTextAreaElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const draftKey = parentId ? draftKeys.reply(issue.space_id, issue.id, parentId) : draftKeys.new(issue.space_id, issue.id);
  const draft = useCommentDraft(draftKey);
  const [{ text: content, tokens }, setValue] = useState(() => fromMarkdown(commentDrafts.get(draftKey).content));
  const setContent = (text: string, extra: MentionToken[] = tokens) => setValue({ text, tokens: extra });
  const markdown = useMemo(() => toMarkdown(content, tokens), [content, tokens]);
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
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  const [active, setActive] = useState(0);
  const [issueHits, setIssueHits] = useState<TeamIssue[]>([]);
  const quick = useQuickActionSlash(issue.space_id, issue.id);
  const [slashAt, setSlashAt] = useState<SlashMatch | null>(null);
  const slashItems = slashAt ? quick.candidates(slashAt.query) : [];
  const prefix = issue.identifier.split('-')[0] ?? '';
  const segments = useMemo(() => splitMentions(content, tokens), [content, tokens]);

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

  // @ 弹层里的任务搜索
  useEffect(() => {
    if (!mention || mention.query.length < 1) {
      setIssueHits([]);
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
    return [...all, ...issues].slice(0, 12);
  }, [mention, catalog, issueHits, issue.id, t]);

  const placeCaret = (pos: number) =>
    requestAnimationFrame(() => {
      box.current?.focus();
      box.current?.setSelectionRange(pos, pos);
    });

  const insertMention = (o: MentionOption) => {
    if (!mention) return;
    const caret = box.current?.selectionStart ?? content.length;
    const token: MentionToken = { kind: o.kind, id: o.id, label: o.label.replace(/[[\]]/g, '') };
    const chip = `${tokenText(token)} `;
    setContent(content.slice(0, mention.start) + chip + content.slice(caret), [...tokens, token]);
    setMention(null);
    placeCaret(mention.start + chip.length);
  };

  /** 粘贴 / 快捷操作带进来的结构化提及换成 chip，光标跟着挪 */
  const absorb = (value: string, caret: number): [string, number] => {
    if (!MENTION_TEST_RE.test(value)) {
      setContent(value);
      return [value, caret];
    }
    const next = fromMarkdown(value, tokens);
    const pos = fromMarkdown(value.slice(0, caret)).text.length;
    setContent(next.text, next.tokens);
    placeCaret(pos);
    return [next.text, pos];
  };

  const onInput = (raw: string, rawCaret: number) => {
    const [value, caret] = absorb(raw, rawCaret);
    setOutcomes(null);
    const q = mentionQueryAt(value, caret);
    setMention(q ? { start: q[0], query: q[1] } : null);
    setSlashAt(q ? null : quick.detect(value, caret));
    setActive(0);
  };

  const pickQuickAction = async (index: number) => {
    const match = slashAt;
    const action = slashItems[index];
    if (!match || !action) return;
    setSlashAt(null);
    const next = await quick.pick(action, content, match);
    if (!next) return;
    const [, caret] = absorb(next.text, next.caret);
    placeCaret(caret);
  };

  /** 退格删 chip 整个删 */
  const deleteChip = (caret: number): boolean => {
    const seg = segments.find((x) => x.token && x.start + x.text.length === caret);
    if (!seg) return false;
    setContent(content.slice(0, seg.start) + content.slice(caret));
    placeCaret(seg.start);
    return true;
  };

  const triggered = (preview?.employees ?? []).filter((e) => !suppressed.has(e.id));
  const canSend = hasReplyIntent(content, annotations) && !busy && !targetGone;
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
      setContent('', []);
      setSlashAt(null);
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
    <div className="relative rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)]" data-comment-draft={draftKey}>
      <ReplyAnnotations draftKey={draftKey} annotations={annotations} disabled={busy} />
      <div className="relative">
      <textarea
        ref={box}
        autoFocus={autoFocus}
        aria-label={parentId ? t('comment.replyPlaceholder') : t('comment.placeholder')}
        placeholder={parentId ? t('comment.replyPlaceholder') : t('comment.placeholder')}
        className={COMPOSER_TEXT}
        value={content}
        onChange={(e) => onInput(e.target.value, e.target.selectionStart ?? e.target.value.length)}
        onScroll={(e) => {
          if (overlay.current) overlay.current.scrollTop = e.currentTarget.scrollTop;
        }}
        onKeyDown={(e) => {
          const el = e.currentTarget;
          if (e.key === 'Backspace' && el.selectionStart === el.selectionEnd && deleteChip(el.selectionStart)) {
            e.preventDefault();
            return;
          }
          if (mention && options.length) {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length);
              return;
            }
            if (e.key === 'Enter' || e.key === 'Tab') {
              e.preventDefault();
              insertMention(options[active]);
              return;
            }
            if (e.key === 'Escape') {
              e.preventDefault();
              setMention(null);
              return;
            }
          }
          if (slashAt && slashItems.length) {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : slashItems.length - 1)) % slashItems.length);
              return;
            }
            if ((e.key === 'Enter' && !e.metaKey && !e.ctrlKey) || e.key === 'Tab') {
              e.preventDefault();
              void pickQuickAction(active);
              return;
            }
            if (e.key === 'Escape') {
              e.preventDefault();
              setSlashAt(null);
              return;
            }
          }
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void send();
          }
          if (e.key === 'Escape' && onCancel) onCancel();
        }}
      />
      {segments.some((x) => x.token) && (
        // 提及 chip 底色层：和输入框同字体同换行，文字透明；任务 chip 可点
        <div ref={overlay} aria-hidden className={cn(COMPOSER_TEXT, 'pointer-events-none absolute inset-0 overflow-hidden text-transparent')}>
          {segments.map((x) =>
            x.token?.kind === 'issue' ? (
              <MentionChip key={x.start} kind="issue" id={x.token.id} label={x.text} className={cn(CHIP_BG, 'pointer-events-auto')} />
            ) : x.token ? (
              <span key={x.start} className={CHIP_BG} data-mention={x.token.kind}>
                {x.text}
              </span>
            ) : (
              <span key={x.start}>{x.text}</span>
            ),
          )}
        </div>
      )}
      </div>
      {mention && options.length > 0 && (
        <div role="listbox" aria-label={t('mention.label')} className="absolute bottom-full left-2 z-[10001] mb-1 w-72 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] p-1 shadow-[var(--shadow-menu)]">
          {options.map((o, i) => (
            <button
              key={`${o.kind}:${o.id}`}
              type="button"
              role="option"
              aria-selected={i === active}
              className={cn('flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-sm', i === active && 'bg-[var(--surface-hover)]')}
              onMouseDown={(e) => {
                e.preventDefault();
                insertMention(o);
              }}
            >
              {o.kind === 'all' ? <AtSign className="h-4 w-4" /> : o.kind === 'issue' ? null : <ActorAvatar name={o.label} type={o.kind} />}
              <span className="truncate">{o.kind === 'issue' ? o.label : `@${o.label}`}</span>
              {o.hint && <span className="ml-auto truncate text-xs text-[var(--text-tertiary)]">{o.hint}</span>}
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
        <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--border-default)] px-3 py-1.5 text-xs" aria-label={t('preview.label')}>
          <span className="text-[var(--text-tertiary)]">{t('preview.willStart')}</span>
          {preview.employees.map((e) => (
            <label key={e.id} className="flex items-center gap-1 rounded-full bg-[var(--surface-chip)] px-2 py-0.5" title={e.reason}>
              <input
                type="checkbox"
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
        <label className="flex items-center gap-1.5 border-t border-[var(--border-default)] px-3 py-1.5 text-xs">
          <input type="checkbox" checked={steer} onChange={(e) => setSteer(e.target.checked)} />
          {t('steer.option', { name: steerRun.employee_name || catalog.actorName('employee', steerRun.employee_id) })}
        </label>
      )}
      <div className="flex items-center gap-2 border-t border-[var(--border-default)] px-2 py-1.5">
        <AttachmentDraft spaceId={issue.space_id} value={files} onChange={setFiles} />
        {isNote(content) && <span className="text-xs text-[var(--text-tertiary)]">{t('comment.noteHint')}</span>}
        <span className="flex-1" />
        {targetGone && <span className="text-xs text-[var(--error-fg)]">{t('annotation.targetDeleted')}</span>}
        {error && <span className="text-xs text-[var(--error-fg)]">{error}</span>}
        {onCancel && (
          <button type="button" className="h-7 rounded-md px-2 text-xs hover:bg-[var(--surface-hover)]" onClick={onCancel}>
            {t('action.cancel')}
          </button>
        )}
        <button
          type="button"
          aria-label={t('comment.send')}
          disabled={!canSend}
          className="flex h-7 items-center gap-1 rounded-md bg-[var(--accent-cta-bg)] px-2 text-xs text-[var(--accent-pure-cta-fg)] disabled:opacity-50"
          onClick={() => void send()}
        >
          <Send className="h-3.5 w-3.5" />
          {t('comment.send')}
        </button>
      </div>
      {outcomes && (
        <ul className="border-t border-[var(--border-default)] px-3 py-1.5 text-xs" aria-label={t('outcome.label')}>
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

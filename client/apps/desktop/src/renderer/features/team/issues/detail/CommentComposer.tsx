/**
 * 评论框：Markdown、@ 提及弹层（成员 / 数字员工 / 小队 / 任务 / @all，插入结构化提及）、附件、
 * `/note` 开头不触发；输入框下方是触发预览（哪些数字员工会开始工作，可取消勾选 → suppress_employee_ids），
 * 有数字员工正在这个任务上运行、且这条评论会路由给它时，提供「织进当前这一轮」（steer_run_ids）。
 * 发送后显示每个目标的触发结果（trigger_outcomes）。
 * `/` 菜单列出快捷操作，选中把渲染好的请求放进草稿（不直接发出）。
 */
import { AtSign, Send, Zap } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../../api';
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
}: {
  issue: TeamIssue;
  runs: TeamRun[];
  parentId?: string;
  autoFocus?: boolean;
  onSent?: (comment: TeamComment) => void;
  onCancel?: () => void;
}) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const box = useRef<HTMLTextAreaElement>(null);
  const [content, setContent] = useState('');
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

  // 触发预览（第 9 项；接口没上线时整块不显示）
  useEffect(() => {
    if (previewOff) return;
    if (!content.trim() || isNote(content)) {
      setPreview(null);
      return;
    }
    const h = setTimeout(() => {
      teamApi
        .post<Preview>(`/team/v1/issues/${issue.id}/comments/trigger-preview`, { content, parent_id: parentId ?? null })
        .then(setPreview)
        .catch((e) => {
          if (decodeTeamError(e).status === 404) setPreviewOff(true);
        });
    }, 350);
    return () => clearTimeout(h);
  }, [content, issue.id, parentId, previewOff]);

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

  const insertMention = (o: MentionOption) => {
    if (!mention) return;
    const caret = box.current?.selectionStart ?? content.length;
    const md = `${mentionMarkdown(o.kind, o.id, o.label)} `;
    const next = content.slice(0, mention.start) + md + content.slice(caret);
    setContent(next);
    setMention(null);
    requestAnimationFrame(() => {
      const pos = mention.start + md.length;
      box.current?.focus();
      box.current?.setSelectionRange(pos, pos);
    });
  };

  const onInput = (value: string, caret: number) => {
    setContent(value);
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
    setContent(next.text);
    requestAnimationFrame(() => {
      box.current?.focus();
      box.current?.setSelectionRange(next.caret, next.caret);
    });
  };

  const triggered = (preview?.employees ?? []).filter((e) => !suppressed.has(e.id));
  /** 正在这个任务上 running、且这条评论会路由给它的运行 → 可以插话 */
  const steerRun = files.length
    ? undefined
    : runs.find((r) => r.status === 'running' && triggered.some((e) => e.id === r.employee_id));

  const send = async () => {
    if (!content.trim() || busy) return;
    setBusy(true);
    try {
      const body = await linkIssueRefs(content, prefix, issue.space_id);
      const comment = await teamApi.post<TeamComment>(`/team/v1/issues/${issue.id}/comments`, {
        content: body,
        parent_id: parentId ?? null,
        attachment_ids: files.map((f) => f.id),
        suppress_employee_ids: [...suppressed],
        steer_run_ids: steerRun && steer ? [steerRun.id] : [],
      });
      setContent('');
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
    <div className="relative rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)]">
      <textarea
        ref={box}
        autoFocus={autoFocus}
        aria-label={parentId ? t('comment.replyPlaceholder') : t('comment.placeholder')}
        placeholder={parentId ? t('comment.replyPlaceholder') : t('comment.placeholder')}
        className="block min-h-[72px] w-full resize-y bg-transparent p-3 text-sm outline-none"
        value={content}
        onChange={(e) => onInput(e.target.value, e.target.selectionStart ?? e.target.value.length)}
        onKeyDown={(e) => {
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
        {error && <span className="text-xs text-[var(--error-fg)]">{error}</span>}
        {onCancel && (
          <button type="button" className="h-7 rounded-md px-2 text-xs hover:bg-[var(--surface-hover)]" onClick={onCancel}>
            {t('action.cancel')}
          </button>
        )}
        <button
          type="button"
          aria-label={t('comment.send')}
          disabled={!content.trim() || busy}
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

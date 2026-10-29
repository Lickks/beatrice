/**
 * 评论框：Markdown、@ 提及弹层（成员 / 数字员工 / 小队 / 任务 / 项目 / @all，插入结构化提及）、附件、
 * `/note` 开头不触发；输入框下方是触发预览（哪些数字员工会开始工作，可取消勾选 → suppress_employee_ids）。
 * 有数字员工正在这个任务上运行、且这条评论会路由给它时，照 Multica 三选一：织进当前这一轮（steer_run_ids）、
 * 本轮结束后开始（普通触发）、停止并重新开始（先停掉那次运行再发，发送按钮变成「停止并发送」）。
 * 默认织进还是本轮结束后由个人偏好定（comments/composerPrefs）；新评论只默认织进没有讨论的运行（分配触发的），
 * 回复只默认织进这条讨论触发的运行（照 Multica steerTopLevelByDefault / steerThreadRunByDefault）。带附件时不能织进。
 * 发送后显示每个目标的触发结果（trigger_outcomes）。
 * `/` 菜单列出快捷操作，选中把渲染好的请求放进草稿（不直接发出）。
 * 输入框是富文本编辑器（comments/CommentEditor，照 Multica）：提及是整块的 chip，发送时是结构化链接，任务 chip 可点开任务；
 * 打完任务编号再敲空格或标点，编号就地变成任务 chip（issueAutolink），发送时再把剩下的纯文本编号转一遍。
 * 草稿（正文 + 批注 + 已传好的附件）存本机，刷新可恢复；有批注时上方显示批注计数，发送时拼成引用 + 意见 + 整体回复。
 * 文件可以点回形针选、拖到框上任何位置（含外圈）、或直接粘贴（截图），三种方式一样：在光标处放上传占位，传完原位换成图片 / 文件卡片
 * （没聚焦过就接在末尾），挂成嵌入附件，没有待发附件条；还在上传时不能发送（照 Multica 上传闸）。
 *
 * `editing` 给了时是编辑已发的评论（照 Multica comments「编辑和删除」）：同一个编辑器和 @ 候选，触发预览只算新加的 @，
 * 可取消勾选；能再加附件（已有附件在评论卡片上删）；不织进、不停止运行。按钮是「取消 / 保存」。
 */
import { AlertTriangle, AtSign, Check, ChevronDown, Zap } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { SendButton } from '@/components/new-chat/SendButton';
import { Button } from '@/components/ui/button';
import {
  getComposerSendShortcutLabel,
  getComposerSendShortcutPreference,
  resolveComposerEnterIntent,
  useComposerSendShortcutPreference,
} from '@/hooks/useComposerSendShortcutPreference';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../../api';
import { movePicker } from '../../components/pickerKeys';
import { composeAnnotatedReply, hasReplyIntent } from '../../comments/annotations';
import { useComposerPrefs } from '../../comments/composerPrefs';
import { commentDrafts, draftKeys, useCommentDraft } from '../../comments/drafts';
import { CommentEditor, EDITOR_DEBOUNCE_MS, type CommentEditorHandle, type ComposerTrigger } from '../../comments/CommentEditor';
import { ReplyAnnotations } from '../../comments/ReplyAnnotations';
import { useQuickActionSlash } from '../../quick-actions/useQuickActionSlash';
import { recentIssues } from '../../search/recentIssues';
import { FileDropOverlay, FileUploadButton, LegacyDraftAttachments, uploadFiles, useFileDropZone } from '../attachments';
import { useIssueCatalog } from '../catalog';
import { isNote, mentionMarkdown, mentionText } from '../mentions';
import { ProjectIcon } from '../../projects/pickers';
import { StatusIcon } from '../icons';
import { ActorAvatar, squadBlocked } from '../pickers';
import type { TeamComment, TeamIssue, TeamRun, TriggerOutcome } from '../types';
import {
  isClosedIssue,
  isDemoted,
  isImeComposing,
  matchesMention,
  mentionGroupOf,
  orderMentionOptions,
  type MentionOption,
} from './mentionOptions';

interface PreviewEmployee {
  id: string;
  name: string;
  source: string;
  reason: string;
}
interface Preview {
  employees: PreviewEmployee[];
  blocked: { target_type: string; target_id: string; reason_code: string }[];
  /** 这份预览是按哪段正文算的（还没跟上最新输入时不按它停运行，照 Multica isCurrent） */
  body?: string;
}

/** 正在运行的数字员工收到这条评论时怎么处理（照 Multica RecipientAction 的 steer / after_run / restart） */
type RunningAction = 'steer' | 'after_run' | 'restart';

/** 按编号找这个团队空间里的任务；查不到 / 出错是 null */
export async function resolveIssueRef(spaceId: string, ref: string): Promise<{ id: string; identifier: string } | null> {
  try {
    const res = await teamApi.get<{ issues: TeamIssue[] }>(`/team/v1/spaces/${spaceId}/issues?q=${encodeURIComponent(ref)}&limit=5`);
    const hit = res.issues?.find((i) => i.identifier === ref);
    return hit ? { id: hit.id, identifier: hit.identifier } : null;
  } catch {
    return null;
  }
}

/** 选中文字建子任务（编辑器浮条）：在 `parentId` 下建一个只有标题的任务；失败抛带原因的 Error */
export async function createSubIssue(spaceId: string, parentId: string, title: string): Promise<{ id: string; identifier: string }> {
  try {
    const issue = await teamApi.post<TeamIssue>(`/team/v1/spaces/${spaceId}/issues`, { title, parent_id: parentId });
    return { id: issue.id, identifier: issue.identifier };
  } catch (e) {
    throw new Error(decodeTeamError(e).message);
  }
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
      const hit = await resolveIssueRef(spaceId, ref);
      if (hit) ids.set(ref, hit.id);
    }),
  );
  return content.replace(re, (all, lead: string, ref: string) =>
    ids.has(ref) ? `${lead}${mentionMarkdown('issue', ids.get(ref) as string, ref)}` : all,
  );
}

/**
 * 触发预览（照 Multica comment-trigger-chips）：一个 chip 写「<名字> 发送后开始工作」或「发送后 N 个数字员工开始工作」，
 * 点开列出每个数字员工和原因（被 @、任务负责人…），取消勾选的这次不叫醒；被挡下的 @ 也列出来写明原因。
 */
function TriggerPreview({
  preview,
  suppressed,
  onToggle,
}: {
  preview: Preview;
  suppressed: Set<string>;
  onToggle: (id: string, on: boolean) => void;
}) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const starting = preview.employees.filter((e) => !suppressed.has(e.id));
  const label = !starting.length
    ? t('preview.noneStart')
    : starting.length === 1
      ? t('preview.willStartOne', { name: starting[0].name })
      : t('preview.willStartMany', { count: starting.length });
  const avatar = (id: string, name: string) => <ActorAvatar name={name} type="employee" id={id} />;
  const blockedName = (b: Preview['blocked'][number]) =>
    catalog.actorName(b.target_type === 'squad' ? 'squad' : 'employee', b.target_id) || b.target_id;
  return (
    <div className="flex flex-wrap items-center gap-1.5 px-2 pb-1 text-xs" aria-label={t('preview.label')}>
      {preview.employees.length > 0 && (
        <Popover>
          <PopoverTrigger asChild>
            <button
              type="button"
              className="flex h-6 max-w-full items-center gap-1.5 rounded-md px-1.5 font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] aria-expanded:bg-[var(--surface-hover)]"
              data-trigger-preview={starting.length}
            >
              <span className="flex shrink-0 -space-x-1">
                {(starting.length ? starting : preview.employees).slice(0, 4).map((e) => (
                  <span key={e.id} className="rounded-md ring-1 ring-[var(--surface-elevated)]">
                    {avatar(e.id, e.name)}
                  </span>
                ))}
              </span>
              <span className="truncate">{label}</span>
              <ChevronDown className="h-3 w-3 shrink-0" />
            </button>
          </PopoverTrigger>
          <PopoverContent align="start" className="z-[10001] w-72 p-1" aria-label={t('preview.title')}>
            <div className="px-2 pb-1 pt-1.5 text-xs text-[var(--text-secondary)]">{t('preview.title')}</div>
            {preview.employees.map((e) => {
              const on = !suppressed.has(e.id);
              return (
                <label
                  key={e.id}
                  className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-[var(--surface-hover)] has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-[var(--focus-ring)]"
                  title={e.reason}
                >
                  <input type="checkbox" className="sr-only" checked={on} onChange={(ev) => onToggle(e.id, ev.target.checked)} />
                  <span
                    aria-hidden
                    className={cn(
                      'flex h-4 w-4 shrink-0 items-center justify-center rounded border',
                      on ? 'border-transparent bg-[var(--accent-cta-bg)] text-[var(--accent-pure-cta-fg)]' : 'border-[var(--text-tertiary)]',
                    )}
                  >
                    {on && <Check className="h-3 w-3" />}
                  </span>
                  {avatar(e.id, e.name)}
                  <span className={cn('min-w-0 flex-1 truncate', !on && 'text-[var(--text-tertiary)] line-through')}>{e.name}</span>
                  <span className="shrink-0 text-xs text-[var(--text-tertiary)]">
                    {t(`preview.source.${e.source}`, { defaultValue: e.source })}
                  </span>
                </label>
              );
            })}
            <div className="px-2 pb-1 pt-1 text-xs text-[var(--text-tertiary)]">{t('preview.hint')}</div>
          </PopoverContent>
        </Popover>
      )}
      {preview.blocked.map((b) => (
        <span
          key={b.target_id}
          className="flex h-6 items-center gap-1 rounded-md px-1.5 text-[var(--error-fg)]"
          title={t('preview.blockedTitle')}
        >
          <AlertTriangle className="h-3 w-3 shrink-0" />
          {blockedName(b)}
          {' · '}
          {t(`outcome.reason.${b.reason_code}`, { defaultValue: b.reason_code })}
        </span>
      ))}
    </div>
  );
}

export function CommentComposer({
  issue,
  runs,
  parentId,
  editing,
  autoFocus,
  focusToken,
  typed,
  pickedFiles,
  onSent,
  onCancel,
  canReplyTo,
}: {
  issue: TeamIssue;
  runs: TeamRun[];
  /** 讨论根；草稿按它分键，批注可以把实际回复目标定到讨论里的某条回复 */
  parentId?: string;
  /** 正在编辑的评论（见文件头） */
  editing?: TeamComment;
  autoFocus?: boolean;
  /** 变了就把光标送进编辑器（常驻的回复框：点「回复」图标、加批注） */
  focusToken?: number;
  /** 静态壳上敲的第一个字符（见 LazyReplyComposer），挂好后放进编辑器 */
  typed?: string;
  /** 静态壳的回形针上选好的文件，挂好后照常上传进草稿 */
  pickedFiles?: File[];
  onSent?: (comment: TeamComment) => void;
  onCancel?: () => void;
  canReplyTo?: (commentId: string) => boolean;
}) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const prefs = useComposerPrefs();
  const editor = useRef<CommentEditorHandle>(null);
  const sendPref = useComposerSendShortcutPreference().preference;
  const platform = window.electronAPI?.platform;
  const draftKey = editing
    ? draftKeys.edit(issue.space_id, issue.id, editing.id)
    : parentId
      ? draftKeys.reply(issue.space_id, issue.id, parentId)
      : draftKeys.new(issue.space_id, issue.id);
  const draft = useCommentDraft(draftKey);
  useEffect(() => {
    if (focusToken) editor.current?.focus();
  }, [focusToken]);
  useEffect(() => {
    if (typed) editor.current?.insertText(typed);
  }, []);
  const [initial] = useState(() => commentDrafts.get(draftKey).content || editing?.content || '');
  const [markdown, setMarkdown] = useState(initial);
  /** 编辑器防抖里还没回调的内容，发送前补发一次再读（render 里的 markdown 可能落后一个防抖） */
  const latestMd = useRef(initial);
  const annotations = draft.annotations;
  const replyParent = draft.replyTarget?.commentId ?? parentId;
  const targetGone = Boolean(draft.replyTarget && canReplyTo && !canReplyTo(draft.replyTarget.commentId));
  /** 草稿里所有附件：从正文粘贴 / 拖入 / 回形针嵌进去的（embedded）+ 旧版本草稿里留下的非嵌入附件（files，照旧列出） */
  const draftFiles = draft.attachments;
  const files = useMemo(() => draftFiles.filter((f) => !f.embedded), [draftFiles]);
  /** 正文里有还没传完（或传失败还没移除）的粘贴文件：挡住发送 */
  const [uploadingInline, setUploadingInline] = useState(false);
  /** 粘贴 / 拖进 / 回形针选的文件（回复框壳里先选的）：编辑器在光标处放占位上传 */
  const attach = (picked: File[]) => editor.current?.uploadFiles(picked);
  useEffect(() => {
    if (pickedFiles?.length) attach(pickedFiles);
  }, []);
  /** 单个文件：传上去，进草稿并标成「从正文嵌入」，编辑器把占位原位换成图片 / 文件卡片；上传期间草稿被发出 / 清空，传完的就不再落进来（drafts 代次） */
  const embedFile = async (file: File) => {
    const key = draftKey;
    const generation = commentDrafts.generation(key);
    try {
      const [blob] = await uploadFiles(issue.space_id, [file]);
      commentDrafts.addAttachments(key, [{ ...blob, embedded: true }], generation);
      return blob;
    } catch (e) {
      throw new Error(decodeTeamError(e).message);
    }
  };
  const drop = useFileDropZone(attach);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcomes, setOutcomes] = useState<TriggerOutcome[] | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewOff, setPreviewOff] = useState(false);
  const [suppressed, setSuppressed] = useState<Set<string>>(new Set());
  /** 这条消息单独选的处理方式；没选按偏好和所在讨论定（见文件头） */
  const [choice, setChoice] = useState<RunningAction | null>(null);
  const [trigger, setTrigger] = useState<ComposerTrigger | null>(null);
  const [active, setActive] = useState(0);
  const [issueHits, setIssueHits] = useState<TeamIssue[]>([]);
  /** issueHits 是按哪段搜索词查回来的；和当前词对不上说明还在查（弹层写「搜索中」而不是「无结果」） */
  const [hitsFor, setHitsFor] = useState('');
  const quick = useQuickActionSlash(issue.space_id, issue.id);
  const mention = trigger?.char === '@' ? trigger : null;
  const slashAt = trigger?.char === '/' ? trigger : null;
  const slashItems = slashAt ? quick.candidates(slashAt.query) : [];
  const prefix = issue.identifier.split('-')[0] ?? '';

  // 编辑时内容和原文一样就不存草稿（刷新后按原文打开）
  useEffect(
    () => commentDrafts.setContent(draftKey, editing && markdown === editing.content ? '' : markdown),
    [draftKey, markdown, editing],
  );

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
        .post<Preview>(`/team/v1/issues/${issue.id}/comments/trigger-preview`, {
          content: body,
          parent_id: editing ? editing.parent_id : (replyParent ?? null),
          ...(editing ? { editing_comment_id: editing.id } : {}),
        })
        .then((p) => setPreview({ ...p, body }))
        .catch((e) => {
          if (decodeTeamError(e).status === 404) setPreviewOff(true);
        });
    }, 350);
    return () => clearTimeout(h);
  }, [markdown, annotations, issue.id, replyParent, previewOff, editing]);

  // @ 弹层里的任务：没输入时列最近看过的，输入了就搜
  useEffect(() => {
    if (!mention) {
      setIssueHits([]);
      setHitsFor('');
      return;
    }
    if (!mention.query) {
      setIssueHits(recentIssues(issue.space_id) as TeamIssue[]);
      setHitsFor('');
      return;
    }
    const query = mention.query;
    const h = setTimeout(() => {
      teamApi
        .get<{ issues: TeamIssue[] }>(`/team/v1/spaces/${issue.space_id}/issues?q=${encodeURIComponent(query)}&limit=5`)
        .then((r) => setIssueHits(r.issues ?? []))
        .catch(() => setIssueHits([]))
        .finally(() => setHitsFor(query));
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
    ].filter((o) => matchesMention(o.label, q));
    const issues = issueHits
      .filter((i) => i.id !== issue.id)
      .map((i) => ({
        kind: 'issue' as const,
        id: i.id,
        label: i.identifier,
        hint: i.title,
        status: i.status,
        category: i.status_category,
      }));
    // 项目按名字匹配，输入了才列（空 @ 只给人和最近看过的任务）
    const projects = q
      ? catalog.projects
          .filter((p) => matchesMention(p.title, q))
          .slice(0, 2)
          .map((p) => ({ kind: 'project' as const, id: p.id, label: p.title, hint: t('mention.kind.project') }))
      : [];
    // 人和东西都要露出来：项目 + 任务最多 4 条（已取消的排在活着的后面，不挤掉活着的名额），其余给成员 / 数字员工 / 小队
    const things = [...projects, ...issues].sort((a, b) => Number(isDemoted(a, q)) - Number(isDemoted(b, q))).slice(0, 4);
    return orderMentionOptions([...all.slice(0, 12 - things.length), ...things], q);
  }, [mention, catalog, issueHits, issue.id, t]);
  const searching = Boolean(mention?.query) && hitsFor !== mention?.query;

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

  /** 弹层里上下选、Enter / Tab 选中、Esc 关；发送键跟随「应用设置」的发送快捷键（Enter 或 Ctrl/Cmd+Enter，照 Multica send） */
  const onKeyDown = (e: KeyboardEvent): boolean => {
    // 输入法正在组词：回车上屏拼音、方向键选字，都是输入法的，不选候选也不发送
    if (isImeComposing(e)) return false;
    const items = mention ? options.length : slashAt ? slashItems.length : 0;
    if (items) {
      const moved = movePicker(e, active, items);
      if (moved !== null) {
        setActive(moved);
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
    // 在列表 / 代码块 / 引用 / 表格里，回车是编辑器的续项和换行；这时只有 Ctrl/Cmd+Enter 发送
    if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && editor.current?.inBlock()) return false;
    const intent = resolveComposerEnterIntent(e, getComposerSendShortcutPreference(), { turnRunning: false, platform });
    if (intent === 'queue' || intent === 'steer') {
      void send();
      return true;
    }
    if (intent === 'ignore') return true;
    if (e.key === 'Escape' && cancel) {
      cancel();
      return true;
    }
    return false;
  };

  /** 发出去的嵌入附件：正文里还引用着的（嵌入后又从正文删掉的不带） */
  const embeddedIds = draftFiles.filter((f) => f.embedded && markdown.includes(`attachment://${f.id}`)).map((f) => f.id);
  const attachedCount = files.length + embeddedIds.length;
  const triggered = (preview?.employees ?? []).filter((e) => !suppressed.has(e.id));
  const canSend = hasReplyIntent(markdown, annotations) && !busy && !uploadingInline && !targetGone;
  /** 这条评论会路由给、正在这个任务上跑（或刚领走）的运行；编辑不织进也不停止运行 */
  const activeRun = editing
    ? undefined
    : runs.find((r) => (r.status === 'running' || r.status === 'dispatched') && triggered.some((e) => e.id === r.employee_id));
  const canSteer = activeRun?.status === 'running' && !attachedCount;
  // 回复框照 Multica ReplyInput：空着时只有一行，回形针和发送贴在这一行右边；打了字再随内容长高、按钮落到下面一行
  const reply = Boolean(parentId) && !editing;
  const oneLine =
    reply && !activeRun && !markdown.trim() && !annotations.length && !files.length && !uploadingInline && !targetGone && !error && !outcomes;
  const steerHere = activeRun
    ? parentId
      ? Boolean(activeRun.trigger_comment_id && (activeRun.trigger_comment_id === parentId || canReplyTo?.(activeRun.trigger_comment_id)))
      : !activeRun.trigger_comment_id
    : false;
  const steerByDefault = activeRun?.status === 'running' && prefs.runningReply === 'steer' && steerHere;
  const action: RunningAction | null = !activeRun
    ? null
    : choice && (choice !== 'steer' || canSteer)
      ? choice
      : canSteer && steerByDefault
        ? 'steer'
        : 'after_run';
  /** 默认会织进，但带了附件只能等本轮结束（照 Multica SteerAttachmentNotice） */
  const attachmentsBlockSteer = Boolean(attachedCount && steerByDefault && (choice ?? 'steer') === 'steer');
  const activeName = activeRun ? activeRun.employee_name || catalog.actorName('employee', activeRun.employee_id) : '';

  const sendIds = () => ({ attachment_ids: files.map((f) => f.id), inline_attachment_ids: embeddedIds });
  const send = async () => {
    if (!canSend) return;
    if (editor.current?.hasActiveUploads()) {
      setError(t('upload.blocked'));
      return;
    }
    editor.current?.flush();
    const markdown = latestMd.current;
    setBusy(true);
    try {
      const linked = await linkIssueRefs(markdown, prefix, issue.space_id);
      if (editing) {
        const comment = await teamApi.patch<TeamComment>(`/team/v1/comments/${editing.id}`, {
          content: linked,
          expected_revision: editing.revision,
          ...sendIds(),
          suppress_employee_ids: [...suppressed],
        });
        commentDrafts.clear(draftKey);
        onSent?.(comment);
        return;
      }
      const body = composeAnnotatedReply(linked, annotations);
      // 停止并重新开始：先停掉那次运行再发（照 Multica useStopRunsBeforeSend）；预览还没跟上输入时不停
      if (action === 'restart' && activeRun && preview?.body === composeAnnotatedReply(markdown, annotations)) {
        try {
          await teamApi.post(`/team/v1/runs/${activeRun.id}/cancel`);
        } catch {
          setError(t('steer.restartFailed'));
          return;
        }
      }
      const comment = await teamApi.post<TeamComment>(`/team/v1/issues/${issue.id}/comments`, {
        content: body,
        parent_id: replyParent ?? null,
        ...sendIds(),
        suppress_employee_ids: [...suppressed],
        steer_run_ids: activeRun && action === 'steer' ? [activeRun.id] : [],
      });
      commentDrafts.clear(draftKey);
      editor.current?.clear();
      latestMd.current = '';
      setMarkdown('');
      setTrigger(null);
      setPreview(null);
      setSuppressed(new Set());
      setChoice(null);
      setOutcomes(comment.trigger_outcomes?.length ? comment.trigger_outcomes : null);
      setError(null);
      onSent?.(comment);
    } catch (e) {
      setError(decodeTeamError(e).message);
    } finally {
      setBusy(false);
    }
  };

  const cancel = onCancel
    ? () => {
        if (editing) commentDrafts.clear(draftKey);
        onCancel();
      }
    : undefined;

  const nameOf = (o: TriggerOutcome) =>
    catalog.actorName(o.target_type === 'squad' ? 'squad' : 'employee', o.target_id) || o.target_id;

  return (
    <div
      // 新评论 / 编辑：和 Solo 输入框同一个容器（不透明底、12px 圆角、聚焦描边，开壁纸也不发灰）；
      // 讨论里的回复框不画外框（照 Multica ReplyInput），上沿那条分隔线由讨论画
      className={cn(
        'relative transition-colors',
        reply
          ? 'rounded-md'
          : 'rounded-[12px] border border-[var(--chat-input-border)] bg-[var(--chat-input-bg)] focus-within:border-[var(--chat-input-border-focus)]',
      )}
      data-comment-draft={draftKey}
      {...drop.dropZoneProps}
    >
      {drop.isDragOver && <FileDropOverlay />}
      <ReplyAnnotations draftKey={draftKey} annotations={annotations} disabled={busy} />
      <CommentEditor
        ref={editor}
        lists
        debounceMs={EDITOR_DEBOUNCE_MS}
        initial={initial}
        label={
          editing
            ? t('action.edit')
            : parentId
              ? t('comment.replyPlaceholder')
              : t('comment.placeholder', { shortcut: getComposerSendShortcutLabel(sendPref, platform) })
        }
        autoFocus={autoFocus}
        onChange={(md) => {
          latestMd.current = md;
          setMarkdown(md);
          setOutcomes(null);
          // 卸载时补发的最后一次变更也要进草稿（上面的 effect 此时已不在了）
          commentDrafts.setContent(draftKey, editing && md === editing.content ? '' : md);
        }}
        onTrigger={onTrigger}
        onKeyDown={onKeyDown}
        className={reply ? 'max-h-[40vh] overflow-y-auto py-1 pr-20' : undefined}
        onUploadFile={embedFile}
        onUploadingChange={setUploadingInline}
        resolveIssueRef={(ref) => (ref.startsWith(`${prefix}-`) ? resolveIssueRef(issue.space_id, ref) : Promise.resolve(null))}
        onCreateSubIssue={(title) => createSubIssue(issue.space_id, issue.id, title)}
      />
      {mention && (options.length > 0 || mention.query) && (
        <div role="listbox" data-picker-keys="" aria-label={t('mention.label')} className="absolute bottom-full left-2 z-[10001] mb-1 max-h-72 w-80 max-w-[calc(100%-16px)] overflow-y-auto rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] p-1 shadow-[var(--shadow-menu)]">
          {options.length === 0 && (
            <div className="px-2 py-1.5 text-xs text-[var(--text-tertiary)]">{t(searching ? 'mention.searching' : 'mention.noResults')}</div>
          )}
          {options.map((o, i) => {
            const group = mentionGroupOf(o, mention.query);
            const header = group !== (i > 0 ? mentionGroupOf(options[i - 1], mention.query) : null) ? group : null;
            const closed = isClosedIssue(o);
            return (
              <div key={`${o.kind}:${o.id}`}>
                {header && <div className="px-2 pb-0.5 pt-1 text-xs text-[var(--text-tertiary)]">{t(`mention.group.${header}`)}</div>}
                <button
                  type="button"
                  role="option"
                  aria-selected={i === active}
                  title={o.hint ? `${o.label} · ${o.hint}` : o.label}
                  className={cn('flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-sm', i === active && 'bg-[var(--surface-hover)]', closed && 'opacity-60')}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    insertMention(o);
                  }}
                >
                  {o.kind === 'all' ? (
                    <AtSign className="h-4 w-4" />
                  ) : o.kind === 'project' ? (
                    <ProjectIcon value={catalog.projects.find((p) => p.id === o.id)?.icon ?? ''} size={15} />
                  ) : o.kind === 'issue' ? (
                    <StatusIcon status={o.status ? catalog.status(o.status) : undefined} category={o.category} />
                  ) : (
                    <ActorAvatar name={o.label} type={o.kind} id={o.id} />
                  )}
                  <span className={cn('truncate', o.kind === 'issue' ? 'shrink-0 font-mono text-xs' : 'min-w-0 flex-1')}>{mentionText(o.kind, o.label)}</span>
                  {/* 右边写清是成员、数字员工还是小队（不可用时写原因）；类型列不让长名字挤掉，任务标题可以截 */}
                  {(o.hint || o.kind === 'member' || o.kind === 'employee' || o.kind === 'squad') && (
                    <span
                      className={cn(
                        'ml-auto truncate text-xs text-[var(--text-tertiary)]',
                        o.kind === 'issue' ? 'min-w-0' : 'shrink-0 max-w-[45%]',
                        closed && o.kind === 'issue' && 'line-through',
                      )}
                    >
                      {o.hint ?? t(`mention.kind.${o.kind}`)}
                    </span>
                  )}
                </button>
              </div>
            );
          })}
        </div>
      )}
      {slashAt && slashItems.length > 0 && (
        <div role="listbox" data-picker-keys="" aria-label={t('quickAction.label')} className="absolute bottom-full left-2 z-[10001] mb-1 w-72 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] p-1 shadow-[var(--shadow-menu)]">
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
        <TriggerPreview
          preview={preview}
          suppressed={suppressed}
          onToggle={(id, on) =>
            setSuppressed((cur) => {
              const n = new Set(cur);
              if (on) n.delete(id);
              else n.add(id);
              return n;
            })
          }
        />
      )}
      {activeRun && (
        // 两个勾选互斥，都不勾就是「本轮结束后开始」
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 pb-1 text-xs text-[var(--text-secondary)]" data-running-action={action}>
          {canSteer && (
            <label className="flex items-center gap-1.5">
              <input
                type="checkbox"
                className="accent-[var(--text-primary)]"
                checked={action === 'steer'}
                onChange={(e) => setChoice(e.target.checked ? 'steer' : 'after_run')}
              />
              {t('steer.option', { name: activeName })}
            </label>
          )}
          <label className={cn('flex items-center gap-1.5', action === 'restart' && 'text-[var(--error-fg)]')}>
            <input
              type="checkbox"
              className="accent-[var(--error-fg)]"
              checked={action === 'restart'}
              onChange={(e) => setChoice(e.target.checked ? 'restart' : 'after_run')}
            />
            {t('steer.restartOption', { name: activeName })}
          </label>
          {action === 'after_run' && <span className="text-[var(--text-tertiary)]">{t('steer.afterRunHint', { name: activeName })}</span>}
        </div>
      )}
      {attachmentsBlockSteer && <p className="px-3 pb-1 text-xs text-[var(--text-tertiary)]">{t('steer.attachmentNotice')}</p>}
      <div className={cn('flex items-center gap-2 pb-2', reply ? 'px-0' : 'px-2', oneLine && 'absolute bottom-0.5 right-0 pb-0')}>
        <FileUploadButton onSelect={attach} />
        <LegacyDraftAttachments
          value={files}
          onChange={(next) => files.filter((f) => !next.includes(f)).forEach((f) => commentDrafts.removeAttachment(draftKey, f.id))}
        />
        {isNote(markdown) && <span className="text-xs text-[var(--text-tertiary)]">{t('comment.noteHint')}</span>}
        <span className="flex-1" />
        {uploadingInline && <span className="text-xs text-[var(--text-tertiary)]">{t('upload.blocked')}</span>}
        {targetGone && <span className="text-xs text-[var(--error-fg)]">{t('annotation.targetDeleted')}</span>}
        {error && <span className="text-xs text-[var(--error-fg)]">{error}</span>}
        {cancel && (
          <button type="button" className="h-7 rounded-md px-2 text-xs hover:bg-[var(--surface-hover)]" onClick={cancel}>
            {t('action.cancel')}
          </button>
        )}
        {editing ? (
          <button
            type="button"
            className="h-7 rounded-md bg-[var(--accent-cta-bg)] px-2 text-xs text-[var(--accent-pure-cta-fg)] disabled:opacity-50"
            disabled={!canSend}
            onClick={() => void send()}
          >
            {t('action.save')}
          </button>
        ) : action === 'restart' ? (
          <Button size="sm" tone="danger-solid" className="rounded-full" disabled={!canSend} onClick={() => void send()}>
            {t('steer.restartSend')}
          </Button>
        ) : (
          <SendButton ariaLabel={t('comment.send')} disabled={!canSend} onClick={() => void send()} />
        )}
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

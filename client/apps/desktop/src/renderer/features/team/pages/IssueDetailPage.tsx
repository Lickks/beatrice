/**
 * 任务详情（照 Multica issue-detail）：
 * - 头部：面包屑（[来处 ›] 项目 › 编号）、问员工、订阅、置顶、删除。从收件箱 / 我的任务点进来（路由 state.from）时
 *   面包屑前多一个「收件箱」/「我的任务」，点了后退回去（那边从地址恢复选中和页签）
 * - 主栏：「<数字员工> 在工作」状态条、标题（多行自动增高）、属性栏收起时的紧凑属性条（状态、优先级、负责人、最近一次运行）、
 *   最近一次运行失败的红条、描述编辑（和新建任务同一个所见即所得编辑器；revision 冲突时提示）、子任务（按阶段）、
 *   时间线、吸在底部的评论框
 * - 右栏（Multica 顺序）：属性、快捷操作、唤醒、重复、合并请求、交付物、执行日志、用量、创建者与时间
 * - 「问员工」打开后，最右边再停靠一栏和数字员工的私下对话（chat/IssueChatDock），属性栏收进头部「属性」按钮，
 *   成「任务详情 + 对话」两栏；放不下「任务详情 480 + 对话 420」时对话改成浮在右侧的抽屉，任务详情不被挤
 * - 头部放不下时（页面窄于 720），置顶 / 删除收进「…」菜单、订阅收成铃铛图标，任务编号和「问员工」一直看得见
 */
import { ChevronLeft, MessageCircle, MoreHorizontal, Pin, PinOff, Trash2 } from 'lucide-react';
import { lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate, useParams } from 'react-router-dom';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { MENU_ITEM_CLASS } from '@/features/cc-agent/sidebar/menuStyles';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../api';
import { DOCK_WIDTH, IssueChatDock } from '../chat/IssueChatDock';
import { AnnotatableDescription } from '../comments/AnnotatableDescription';
import { TeamPage, WhenAsideHidden } from '../components/TeamPage';
import { SubscribeButton } from '../inbox/SubscribeButton';
import { IssueCatalogProvider, useIssueCatalog } from '../issues/catalog';
import { CommentComposer } from '../issues/detail/CommentComposer';
import { DeliverablesSection } from '../issues/detail/DeliverablesSection';
import { DuplicatesSection } from '../issues/detail/DuplicatesSection';
import { ExecutionLog, FailedRunBanner, isActiveRun, latestFailedRun } from '../issues/detail/ExecutionLog';
import { BlockedOnLine, UnblockDialog } from '../issues/detail/BlockedOn';
import { IssueProperties, PropertyStrip } from '../issues/detail/IssueProperties';
import { SubIssues } from '../issues/detail/SubIssues';
import { Timeline } from '../issues/detail/Timeline';
import { useIssueDetail } from '../issues/detail/useIssueDetail';
import type { HandoffChoice } from '../issues/pickers';
import { useIssueWriter } from '../issues/runConfirm';
import type { TeamIssue } from '../issues/types';
import { promptsUnblock } from '../issues/unblock';
import { teamPath, useTeamSpaceId } from '../nav';
import { QuickActionsSection } from '../quick-actions/QuickActionsSection';
import { rememberIssue } from '../search/recentIssues';
import { IssueUsageSection } from '../usage/IssueUsageSection';
import { PullRequestsSection } from '../vcs/PullRequestsSection';
import { WakeupHeaderChip } from '../wakeups/WakeupHeaderChip';
import { WAKEUPS_SECTION_ID, WakeupsSection } from '../wakeups/WakeupsSection';

const CommentEditor = lazy(() => import('../comments/CommentEditor').then((m) => ({ default: m.CommentEditor })));

interface PinRow {
  id: string;
  item_type: string;
  item_id: string;
}

function usePin(spaceId: string, issueId: string) {
  const [pin, setPin] = useState<PinRow | null>(null);
  useEffect(() => {
    teamApi
      .get<PinRow[]>(`/team/v1/spaces/${spaceId}/pins`)
      .then((list) => setPin((list ?? []).find((p) => p.item_type === 'issue' && p.item_id === issueId) ?? null))
      .catch(() => setPin(null));
  }, [spaceId, issueId]);
  const toggle = async () => {
    if (pin) {
      await teamApi.del(`/team/v1/pins/${pin.id}`);
      setPin(null);
    } else {
      setPin(await teamApi.post<PinRow>(`/team/v1/spaces/${spaceId}/pins`, { item_type: 'issue', item_id: issueId }));
    }
  };
  return { pinned: Boolean(pin), toggle };
}

/** 任务详情最少留多宽，才和「问员工」并排停靠；不够就让对话浮成抽屉 */
const DETAIL_MIN_WIDTH = 480;
/** 任务详情页面窄于它时，头部的置顶 / 删除收进「…」 */
const HEADER_TIGHT_WIDTH = 720;

/**
 * 「问员工」怎么摆：外层（任务详情 + 对话）放得下「任务详情 480 + 对话 420」就并排停靠，对话最宽到给任务详情留够 480；
 * 放不下就浮成抽屉。任务详情本身窄于 720 时头部收紧。
 */
export function issueChatLayout(boxWidth: number, pageWidth: number) {
  return {
    docked: boxWidth >= DETAIL_MIN_WIDTH + DOCK_WIDTH,
    dockMaxWidth: boxWidth - DETAIL_MIN_WIDTH,
    tight: pageWidth < HEADER_TIGHT_WIDTH,
  };
}

/** 量外层（任务详情 + 对话栏）和任务详情本身的宽度 */
function useWidths() {
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const [widths, setWidths] = useState({ box: Number.POSITIVE_INFINITY, page: Number.POSITIVE_INFINITY });
  useEffect(() => {
    const page = box?.firstElementChild;
    if (!box || !page || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      setWidths((w) => {
        const next = { ...w };
        for (const e of entries) {
          if (e.target === box) next.box = e.contentRect.width;
          else if (e.target === page) next.page = e.contentRect.width;
        }
        return next;
      });
    });
    ro.observe(box);
    ro.observe(page);
    return () => ro.disconnect();
  }, [box]);
  return { ref: setBox, ...widths };
}

interface BackLink {
  label: string;
  onClick: () => void;
}

/** 从哪个列表页点进来的：收件箱 / 我的任务（路由 state.from 是那一页带选中的地址） */
function useBackLink(back: BackLink | undefined): BackLink | undefined {
  const { t } = useTranslation('teamIssues');
  const { t: ti } = useTranslation('teamInbox');
  const navigate = useNavigate();
  const from = (useLocation().state as { from?: unknown } | null)?.from;
  if (back) return back;
  if (typeof from !== 'string') return undefined;
  const page = from.split('?')[0];
  const label = page.endsWith('/inbox') ? ti('page.title') : page.endsWith('/my-issues') ? t('page.myIssues') : '';
  return label ? { label, onClick: () => navigate(-1) } : undefined;
}

function DetailBody({ issueId, extraActions, back }: { issueId: string; extraActions?: ReactNode; back?: BackLink }) {
  const { t, i18n } = useTranslation('teamIssues');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const backLink = useBackLink(back);
  const catalog = useIssueCatalog();
  const dialog = useOptionalConfirmDialog();
  const write = useIssueWriter();
  const detail = useIssueDetail(issueId);
  const { issue, setIssue } = detail;
  const { pinned, toggle: togglePin } = usePin(spaceId, issueId);
  const [parent, setParent] = useState<TeamIssue | null>(null);
  const [title, setTitle] = useState('');
  const [editingDesc, setEditingDesc] = useState(false);
  const [desc, setDesc] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [chatOpen, setChatOpen] = useState(false);
  /** 正在填「等谁 / 做什么」：改成受阻的那次改动（只改等谁时是空改动） */
  const [blocking, setBlocking] = useState<{ patch: Record<string, unknown>; handoff?: HandoffChoice } | null>(null);
  const widths = useWidths();
  const workingIds = useMemo(
    () => new Set(detail.runs.filter((r) => r.status === 'running').map((r) => r.employee_id)),
    [detail.runs],
  );

  useEffect(() => {
    if (issue) setTitle(issue.title);
  }, [issue?.title, issue?.revision]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (issue) rememberIssue(spaceId, issue);
  }, [spaceId, issue?.id, issue?.title, issue?.status_category]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!issue?.parent_id) return setParent(null);
    teamApi.get<TeamIssue>(`/team/v1/issues/${issue.parent_id}`).then(setParent).catch(() => setParent(null));
  }, [issue?.parent_id]);

  if (detail.notFound) {
    return (
      <TeamPage title={t('page.issues')}>
        <p className="p-6 text-sm text-[var(--text-tertiary)]">{t('detail.notFound')}</p>
      </TeamPage>
    );
  }
  if (!issue) return <TeamPage title={t('page.issues')} />;

  /** 改属性：确认窗 → PATCH；冲突 / 失败提示并重取 */
  const change = async (patch: Record<string, unknown>, handoff?: HandoffChoice) => {
    try {
      const saved = await write(issue, patch, handoff);
      if (saved) setIssue({ ...issue, ...saved });
      setNotice(null);
      return saved;
    } catch (e) {
      const err = decodeTeamError(e);
      setNotice(err.code === 'team_issue_revision_conflict' ? t('detail.conflict') : err.message);
      detail.loadIssue();
      return null;
    }
  };

  /** 属性栏 / 属性条的改动：改成受阻先弹「等谁 / 做什么」（可跳过） */
  const changeProps = (patch: Record<string, unknown>, handoff?: HandoffChoice) => {
    if (promptsUnblock(issue.status, patch.status)) return setBlocking({ patch, handoff });
    void change(patch, handoff);
  };

  const saveTitle = () => {
    const next = title.trim();
    if (!next || next === issue.title) return setTitle(issue.title);
    void change({ title: next, expected_revision: issue.revision });
  };
  const saveDesc = async () => {
    const saved = await change({ description: desc, expected_revision: issue.revision });
    if (saved) setEditingDesc(false);
  };

  const project = catalog.projects.find((p) => p.id === issue.project_id);
  const working = detail.runs.filter((r) => r.status === 'running');
  const queued = detail.runs.filter((r) => isActiveRun(r) && r.status !== 'running');
  const date = (iso: string) => new Date(iso).toLocaleString(i18n.language);
  const { docked: chatDocked, dockMaxWidth, tight } = issueChatLayout(widths.box, widths.page);
  const category = catalog.status(issue.status)?.category ?? issue.status_category;

  const breadcrumb = (
    <span className="flex min-w-0 items-center gap-1">
      {backLink && (
        <>
          <button
            type="button"
            className="-ml-1 flex shrink-0 items-center gap-0.5 rounded-md px-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
            style={WINDOW_NO_DRAG_STYLE}
            onClick={backLink.onClick}
          >
            <ChevronLeft className="h-3.5 w-3.5" />
            {backLink.label}
          </button>
          <span className="text-[var(--text-tertiary)]">›</span>
        </>
      )}
      {project && (
        <>
          <button
            type="button"
            // 窄了只截项目名，任务编号永远完整
            className="min-w-0 truncate text-[var(--text-secondary)] hover:underline"
            title={project.title}
            style={WINDOW_NO_DRAG_STYLE}
            onClick={() => navigate(teamPath(spaceId, `projects/${project.id}`))}
          >
            {project.title}
          </button>
          <span className="text-[var(--text-tertiary)]">›</span>
        </>
      )}
      <span className="shrink-0 whitespace-nowrap">{issue.identifier}</span>
    </span>
  );

  const pinAction = () => void togglePin().catch((e) => setNotice(decodeTeamError(e).message));
  const remove = async () => {
    const ok = dialog
      ? await dialog.confirm({
          title: t('detail.deleteTitle'),
          description: t('detail.deleteDescription'),
          confirmText: t('action.delete'),
          confirmVariant: 'destructive',
        })
      : true;
    if (!ok) return;
    try {
      await teamApi.del(`/team/v1/issues/${issue.id}`);
      // 和「已创建 UX-n」同一种提示条
      toast.success(t('detail.deleted', { id: issue.identifier }));
      navigate(teamPath(spaceId, 'issues'));
    } catch (e) {
      setNotice(decodeTeamError(e).message);
    }
  };

  const aside = (
    <div>
      <IssueProperties
        issue={issue}
        parent={parent}
        runFailed={Boolean(latestFailedRun(detail.runs))}
        working={workingIds}
        onChange={changeProps}
        onEditUnblock={() => setBlocking({ patch: {} })}
      />
      <UnblockDialog
        issue={issue}
        open={blocking !== null}
        onOpenChange={(open) => !open && setBlocking(null)}
        onConfirm={(unblock) => {
          const { patch, handoff } = blocking ?? { patch: {} };
          // 只改等谁：跳过 / 清空都发 unblock: null；改成受阻时跳过就只改状态
          const next = unblock || !('status' in patch) ? { ...patch, unblock } : patch;
          void change(next, handoff);
        }}
      />
      <QuickActionsSection spaceId={spaceId} issueId={issue.id} />
      <WakeupsSection
        issueId={issue.id}
        closed={category === 'done' || category === 'closed'}
        defaultEmployeeId={issue.assignee_type === 'employee' ? (issue.assignee_id ?? undefined) : undefined}
      />
      <DuplicatesSection issue={issue} onChange={change} />
      <PullRequestsSection issueId={issue.id} identifier={issue.identifier} />
      <DeliverablesSection issueId={issue.id} />
      <ExecutionLog runs={detail.runs} onChanged={detail.loadRuns} />
      <IssueUsageSection issueId={issue.id} />
      <section className="border-t border-[var(--border-default)] px-4 py-3 text-xs text-[var(--text-secondary)]">
        <div>
          {t('field.creator')}：{catalog.actorName(issue.creator_type, issue.creator_id) || '—'}
        </div>
        <div>
          {t('field.createdAt')}：{date(issue.created_at)}
        </div>
        <div>
          {t('field.updatedAt')}：{date(issue.updated_at)}
        </div>
      </section>
    </div>
  );

  const page = (
    <TeamPage
      title={breadcrumb}
      aside={aside}
      // 对话开着时属性栏收进「属性」按钮（点了浮出来），任务详情 + 对话两栏
      asideMinPage={chatOpen ? Number.POSITIVE_INFINITY : undefined}
      // 对话停靠在右边时窗口按钮在对话栏头上，任务头部不用让位，工具栏多出 144px
      windowInset={!(chatOpen && chatDocked)}
      actions={
        <>
          <button
            type="button"
            aria-pressed={chatOpen}
            title={t('detail.askEmployeeHint')}
            className={cn(
              'flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
              chatOpen && 'bg-[var(--surface-hover)] text-foreground',
            )}
            onClick={() => setChatOpen((v) => !v)}
          >
            <MessageCircle size={14} strokeWidth={1.8} />
            {t('detail.askEmployee')}
          </button>
          <WakeupHeaderChip
            issueId={issue.id}
            onOpen={() => document.getElementById(WAKEUPS_SECTION_ID)?.scrollIntoView({ block: 'nearest' })}
          />
          <SubscribeButton issueId={issue.id} working={workingIds} compact={tight} />
          {tight ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={t('detail.more')}
                  title={t('detail.more')}
                  className="rounded-md p-1.5 hover:bg-[var(--surface-hover)]"
                >
                  <MoreHorizontal className="h-4 w-4" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-32">
                <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={pinAction}>
                  {pinned ? t('detail.unpin') : t('detail.pin')}
                </DropdownMenuItem>
                <DropdownMenuItem className={MENU_ITEM_CLASS} variant="danger" onSelect={() => void remove()}>
                  {t('detail.delete')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <>
              <button
                type="button"
                aria-label={pinned ? t('detail.unpin') : t('detail.pin')}
                title={pinned ? t('detail.unpin') : t('detail.pin')}
                className="rounded-md p-1.5 hover:bg-[var(--surface-hover)]"
                onClick={pinAction}
              >
                {pinned ? <PinOff className="h-4 w-4" /> : <Pin className="h-4 w-4" />}
              </button>
              <button
                type="button"
                aria-label={t('detail.delete')}
                title={t('detail.delete')}
                className="rounded-md p-1.5 hover:bg-[var(--surface-hover)]"
                onClick={() => void remove()}
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </>
          )}
          {extraActions}
        </>
      }
    >
      <div className="min-h-full">
        <div className="mx-auto max-w-3xl px-6 py-4">
          {(working.length > 0 || queued.length > 0) && (
            <div
              className="mb-3 flex items-center gap-2 rounded-md bg-[var(--surface-chip)] px-3 py-1.5 text-xs"
              role="status"
              data-working={working.length > 0 || undefined}
            >
              <span className="h-2 w-2 animate-pulse rounded-full bg-[var(--accent-cta-bg)]" aria-hidden />
              {working.length > 0
                ? t('detail.working', { names: [...new Set(working.map((r) => r.employee_name))].join('、') })
                : t('detail.queued', { names: [...new Set(queued.map((r) => r.employee_name))].join('、') })}
            </div>
          )}
          {notice && <p className="mb-2 text-xs text-[var(--error-fg)]">{notice}</p>}
          {/* 标题随内容自动增高、整段换行（Enter 保存，不插换行） */}
          <textarea
            aria-label={t('field.title')}
            rows={1}
            className="w-full resize-none bg-transparent text-xl font-semibold outline-none [field-sizing:content]"
            value={title}
            onChange={(e) => setTitle(e.target.value.replace(/\n/g, ' '))}
            onBlur={saveTitle}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                (e.target as HTMLTextAreaElement).blur();
              }
            }}
          />
          <WhenAsideHidden>
            <PropertyStrip issue={issue} runs={detail.runs} onChange={changeProps} onRunsChanged={detail.loadRuns} />
          </WhenAsideHidden>
          <BlockedOnLine issue={issue} />
          <FailedRunBanner runs={detail.runs} onChanged={detail.loadRuns} />
          <div className="mt-3">
            {editingDesc ? (
              <div className="flex flex-col gap-1">
                {/* 和新建任务的描述同一个所见即所得编辑器；Ctrl/Cmd+Enter 保存，Esc 取消 */}
                <div className="rounded-md border border-[var(--border-default)] bg-[var(--chat-input-bg)] focus-within:border-[var(--chat-input-border-focus)]">
                  <Suspense fallback={<div className="min-h-[160px]" />}>
                    <CommentEditor
                      lists
                      autoFocus
                      initial={desc}
                      label={t('field.description')}
                      className="max-h-[60vh] min-h-[160px] overflow-y-auto p-2"
                      onChange={setDesc}
                      onTrigger={() => {}}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                          void saveDesc();
                          return true;
                        }
                        if (e.key === 'Escape') {
                          setEditingDesc(false);
                          return true;
                        }
                        return false;
                      }}
                    />
                  </Suspense>
                </div>
                <div className="flex justify-end gap-1">
                  <button type="button" className="h-7 rounded-md px-2 text-xs hover:bg-[var(--surface-hover)]" onClick={() => setEditingDesc(false)}>
                    {t('action.cancel')}
                  </button>
                  <button
                    type="button"
                    className="h-7 rounded-md bg-[var(--accent-cta-bg)] px-2 text-xs text-[var(--accent-pure-cta-fg)]"
                    onClick={() => void saveDesc()}
                  >
                    {t('action.save')}
                  </button>
                </div>
              </div>
            ) : (
              <div
                role="button"
                tabIndex={0}
                aria-label={t('detail.editDescription')}
                // 正文和编辑器（richMarkdown）、Solo 消息正文同一档：15px / 1.6
                className="block w-full cursor-text rounded-md p-1 text-left hover:bg-[var(--surface-hover-soft)] [&_[data-comment-content]>div]:text-15 [&_[data-comment-content]>div]:leading-[1.6]"
                onClick={(e) => {
                  // 点链接 / 提及，或刚拖选完文字（要批注）时不进编辑
                  if ((e.target as HTMLElement).closest('a, [role="link"]') || window.getSelection()?.toString().trim()) return;
                  setDesc(issue.description);
                  setEditingDesc(true);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && e.target === e.currentTarget) {
                    setDesc(issue.description);
                    setEditingDesc(true);
                  }
                }}
              >
                {issue.description ? (
                  <AnnotatableDescription issue={issue} />
                ) : (
                  <span className="text-sm text-[var(--text-tertiary)]">{t('create.descriptionPlaceholder')}</span>
                )}
              </div>
            )}
          </div>
          <SubIssues issue={issue} data={detail.children} />
          <section className="mt-8" aria-label={t('detail.activity')}>
            <h2 className="mb-2 text-sm font-medium">{t('detail.activity')}</h2>
            <Timeline
              issue={issue}
              entries={detail.entries}
              runs={detail.runs}
              supplements={detail.supplements}
              onChanged={detail.loadTimeline}
            />
          </section>
          {/* 评论框吸在中栏底部（照 Multica），长时间线里不用先滚到底再写；垫底色（开壁纸时只留一层顶部渐隐的背后模糊，不带底色，见 globals.css .team-comment-dock），下面滚过的评论不会从框底下露出来 */}
          <div className="team-comment-dock sticky bottom-0 z-10 pb-4 pt-3">
            <CommentComposer issue={issue} runs={detail.runs} onSent={detail.loadTimeline} />
          </div>
        </div>
      </div>
    </TeamPage>
  );
  // 一直包一层，开关「问员工」时任务页不重挂（滚动位置、正在编辑的描述都留着）；第一个子元素必须是任务页（量宽度用）
  return (
    <div ref={widths.ref} className="relative flex h-full min-w-0 flex-1">
      {page}
      {chatOpen && (
        <IssueChatDock
          issue={issue}
          drawer={!chatDocked}
          maxWidth={dockMaxWidth}
          onClose={() => setChatOpen(false)}
        />
      )}
    </div>
  );
}

/**
 * 嵌在别处（收件箱）时：`extraActions` 追加到头部右侧；`back` 在面包屑最前放一个返回（窄窗口回到通知列表）。
 */
export function IssueDetailPage({ extraActions, back }: { extraActions?: ReactNode; back?: BackLink } = {}) {
  const spaceId = useTeamSpaceId();
  const { issueId = '' } = useParams<{ issueId: string }>();
  return (
    <IssueCatalogProvider spaceId={spaceId}>
      <DetailBody key={issueId} issueId={issueId} extraActions={extraActions} back={back} />
    </IssueCatalogProvider>
  );
}

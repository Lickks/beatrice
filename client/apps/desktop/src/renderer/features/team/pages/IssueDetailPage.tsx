/**
 * 任务详情（照 Multica issue-detail）：
 * - 头部：面包屑（项目 › 编号）、订阅、置顶、删除
 * - 主栏：「<数字员工> 在工作」状态条、标题与描述编辑（revision 冲突时提示）、子任务（按阶段）、时间线、评论框
 * - 右栏（Multica 顺序）：属性、快捷操作、唤醒、重复、Pull requests、交付物、执行日志、用量、创建者与时间
 */
import { Pin, PinOff, Trash2 } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';

import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';

import { decodeTeamError, teamApi } from '../api';
import { AnnotatableDescription } from '../comments/AnnotatableDescription';
import { TeamPage } from '../components/TeamPage';
import { SubscribeButton } from '../inbox/SubscribeButton';
import { IssueCatalogProvider, useIssueCatalog } from '../issues/catalog';
import { CommentComposer } from '../issues/detail/CommentComposer';
import { DeliverablesSection } from '../issues/detail/DeliverablesSection';
import { DuplicatesSection } from '../issues/detail/DuplicatesSection';
import { ExecutionLog, isActiveRun } from '../issues/detail/ExecutionLog';
import { IssueProperties } from '../issues/detail/IssueProperties';
import { SubIssues } from '../issues/detail/SubIssues';
import { Timeline } from '../issues/detail/Timeline';
import { useIssueDetail } from '../issues/detail/useIssueDetail';
import type { HandoffChoice } from '../issues/pickers';
import { useIssueWriter } from '../issues/runConfirm';
import type { TeamIssue } from '../issues/types';
import { teamPath, useTeamSpaceId } from '../nav';
import { QuickActionsSection } from '../quick-actions/QuickActionsSection';
import { rememberIssue } from '../search/recentIssues';
import { IssueUsageSection } from '../usage/IssueUsageSection';
import { PullRequestsSection } from '../vcs/PullRequestsSection';
import { WakeupHeaderChip } from '../wakeups/WakeupHeaderChip';
import { WAKEUPS_SECTION_ID, WakeupsSection } from '../wakeups/WakeupsSection';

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

function DetailBody({ issueId, extraActions }: { issueId: string; extraActions?: ReactNode }) {
  const { t, i18n } = useTranslation('teamIssues');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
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
  const category = catalog.status(issue.status)?.category ?? issue.status_category;

  const breadcrumb = (
    <span className="flex min-w-0 items-center gap-1">
      {project && (
        <>
          <button
            type="button"
            className="truncate text-[var(--text-secondary)] hover:underline"
            onClick={() => navigate(teamPath(spaceId, `projects/${project.id}`))}
          >
            {project.title}
          </button>
          <span className="text-[var(--text-tertiary)]">›</span>
        </>
      )}
      <span>{issue.identifier}</span>
    </span>
  );

  const aside = (
    <div>
      <IssueProperties issue={issue} parent={parent} onChange={(p, handoff) => void change(p, handoff)} />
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
      <section className="border-t border-[var(--border-default)] px-4 py-3 text-xs text-[var(--text-tertiary)]">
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

  return (
    <TeamPage
      title={breadcrumb}
      aside={aside}
      actions={
        <>
          <WakeupHeaderChip
            issueId={issue.id}
            onOpen={() => document.getElementById(WAKEUPS_SECTION_ID)?.scrollIntoView({ block: 'nearest' })}
          />
          <SubscribeButton issueId={issue.id} />
          <button
            type="button"
            aria-label={pinned ? t('detail.unpin') : t('detail.pin')}
            title={pinned ? t('detail.unpin') : t('detail.pin')}
            className="rounded-md p-1.5 hover:bg-[var(--surface-hover)]"
            onClick={() => void togglePin().catch((e) => setNotice(decodeTeamError(e).message))}
          >
            {pinned ? <PinOff className="h-4 w-4" /> : <Pin className="h-4 w-4" />}
          </button>
          <button
            type="button"
            aria-label={t('detail.delete')}
            title={t('detail.delete')}
            className="rounded-md p-1.5 hover:bg-[var(--surface-hover)]"
            onClick={async () => {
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
                navigate(teamPath(spaceId, 'issues'));
              } catch (e) {
                setNotice(decodeTeamError(e).message);
              }
            }}
          >
            <Trash2 className="h-4 w-4" />
          </button>
          {extraActions}
        </>
      }
    >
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
        <input
          aria-label={t('field.title')}
          className="w-full bg-transparent text-xl font-semibold outline-none"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onBlur={saveTitle}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          }}
        />
        <div className="mt-3">
          {editingDesc ? (
            <div className="flex flex-col gap-1">
              <textarea
                autoFocus
                aria-label={t('field.description')}
                className="min-h-[160px] w-full rounded-md border border-[var(--border-default)] bg-transparent p-2 text-sm outline-none"
                value={desc}
                onChange={(e) => setDesc(e.target.value)}
              />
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
              className="block w-full cursor-text rounded-md p-1 text-left hover:bg-[var(--surface-hover-soft)]"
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
            hasMore={detail.hasMoreTimeline}
            loadingMore={detail.loadingMoreTimeline}
            onLoadMore={detail.loadMoreTimeline}
          />
          <div className="mt-3">
            <CommentComposer issue={issue} runs={detail.runs} onSent={detail.loadTimeline} />
          </div>
        </section>
      </div>
    </TeamPage>
  );
}

/** `extraActions`：嵌在别处（收件箱）时追加到头部右侧的按钮。 */
export function IssueDetailPage({ extraActions }: { extraActions?: ReactNode } = {}) {
  const spaceId = useTeamSpaceId();
  const { issueId = '' } = useParams<{ issueId: string }>();
  return (
    <IssueCatalogProvider spaceId={spaceId}>
      <DetailBody key={issueId} issueId={issueId} extraActions={extraActions} />
    </IssueCatalogProvider>
  );
}

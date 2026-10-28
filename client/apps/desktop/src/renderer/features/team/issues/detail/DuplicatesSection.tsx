/**
 * 任务侧栏「重复」区（照 Multica IssueDuplicateBanner / IssueDuplicatesSection）：
 * - 本任务是谁的重复：原任务一行（带原任务自己的状态），「不是重复」把状态改回 todo（服务端随之清掉标记）
 * - 哪些任务是本任务的重复：每行带提出人
 * 两样都没有时整区不显示。「标为重复…」入口在状态选择器底部（照 Multica StatusPicker），打开 {@link MarkDuplicateDialog}。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';

import { teamApi } from '../../api';
import { useTeamEvents } from '../../events';
import { teamPath } from '../../nav';
import { useIssueCatalog } from '../catalog';
import { StatusIcon } from '../icons';
import { ActorAvatar } from '../pickers';
import type { TeamIssue } from '../types';
import { IssueSearchList } from './IssueSearchList';

interface Duplicates {
  duplicate_of: TeamIssue | null;
  duplicates: TeamIssue[];
}

export function DuplicatesSection({
  issue,
  onChange,
}: {
  issue: TeamIssue;
  /** 改本任务（由页面负责确认窗、乐观更新和冲突处理），返回保存后的任务 */
  onChange: (patch: Record<string, unknown>) => Promise<unknown> | void;
}) {
  const { t } = useTranslation('teamIssues');
  const navigate = useNavigate();
  const catalog = useIssueCatalog();
  const [data, setData] = useState<Duplicates>({ duplicate_of: null, duplicates: [] });
  const base = `/team/v1/issues/${encodeURIComponent(issue.id)}/duplicates`;

  const load = useCallback(() => {
    teamApi
      .get<Duplicates>(base)
      .then((d) => setData({ duplicate_of: d?.duplicate_of ?? null, duplicates: d?.duplicates ?? [] }))
      .catch(() => setData({ duplicate_of: null, duplicates: [] }));
  }, [base]);
  useEffect(load, [load, issue.revision]);
  useTeamEvents((e) => {
    if (e.type === 'reset') return load();
    if (e.type !== 'issue:updated' && e.type !== 'issue:deleted') return;
    const p = (e.payload ?? {}) as {
      issue?: { id?: string; duplicate_of_issue_id?: string | null };
      prev?: { duplicate_of_issue_id?: string | null };
      issue_id?: string;
    };
    const ids = [p.issue?.id, p.issue?.duplicate_of_issue_id, p.prev?.duplicate_of_issue_id, p.issue_id];
    if (ids.includes(issue.id) || data.duplicates.some((d) => ids.includes(d.id))) load();
  });

  const go = (id: string) => navigate(teamPath(issue.space_id, `issues/${id}`));
  const row = (other: TeamIssue, lead: ReactNode) => (
    <button
      key={other.id}
      type="button"
      className="flex w-full min-w-0 items-center gap-1.5 rounded-md px-1 py-1 text-left text-13 hover:bg-sidebar-item-hover"
      onClick={() => go(other.id)}
    >
      {lead}
      <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{other.identifier}</span>
      <span className="min-w-0 truncate">{other.title}</span>
    </button>
  );

  const { duplicate_of: original, duplicates } = data;
  if (!original && duplicates.length === 0) return null;
  return (
    <section className="border-t border-[var(--border-default)] px-4 py-3" aria-label={t('relations.duplicates')}>
      <h2 className="mb-1 text-xs font-medium text-[var(--text-secondary)]">
        {t('relations.duplicates')}
        {duplicates.length > 0 && <span className="ml-1 text-[var(--text-tertiary)]">{duplicates.length}</span>}
      </h2>
      {original && (
        <div className="flex items-center gap-1" data-testid="duplicate-of">
          <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{t('relations.duplicateOf')}</span>
          <div className="min-w-0 flex-1">
            {row(original, <StatusIcon status={catalog.status(original.status)} category={original.status_category} />)}
          </div>
          <button
            type="button"
            className="h-6 shrink-0 rounded-md px-1.5 text-xs text-[var(--text-tertiary)] hover:bg-sidebar-item-hover hover:text-[var(--text-primary)]"
            onClick={() => void onChange({ status: 'todo' })}
          >
            {t('relations.unmark')}
          </button>
        </div>
      )}
      {duplicates.map((d) =>
        row(d, <ActorAvatar name={catalog.actorName(d.creator_type, d.creator_id) || '?'} type={d.creator_type} id={d.creator_id} hoverCard />),
      )}
    </section>
  );
}

/** 照 Multica MarkDuplicateIssueModal：搜原任务，选中后 PATCH duplicate_of_issue_id（服务端同时改成 cancelled）。 */
export function MarkDuplicateDialog(props: {
  issue: TeamIssue;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (original: TeamIssue) => void;
}) {
  const { t } = useTranslation('teamIssues');
  return <IssuePickDialog {...props} title={t('relations.markDuplicate')} hint={t('relations.markDuplicateHint')} />;
}

/** 选另一个任务的弹窗（标为重复、设置父任务、添加子任务共用）：按编号或标题搜本空间的任务，不列本任务。 */
export function IssuePickDialog({
  issue,
  open,
  onOpenChange,
  onPick,
  title,
  hint,
}: {
  issue: TeamIssue;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (picked: TeamIssue) => void;
  title: string;
  hint: string;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-x-0 top-[15vh] z-[10000] mx-auto h-fit w-[480px] max-w-[calc(100vw-32px)] p-3"
          style={WINDOW_NO_DRAG_STYLE}
        >
          <Dialog.Title className="text-sm font-medium">{title}</Dialog.Title>
          <Dialog.Description className="mb-2 text-xs text-[var(--text-tertiary)]">{hint}</Dialog.Description>
          {open && (
            <IssueSearchList
              spaceId={issue.space_id}
              excludeIds={[issue.id]}
              onPick={(o) => {
                onOpenChange(false);
                onPick(o);
              }}
            />
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

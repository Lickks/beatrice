/**
 * 任务侧栏「重复」区（照 Multica IssueDuplicateBanner / IssueDuplicatesSection）：
 * - 本任务是谁的重复：原任务一行（带原任务自己的状态），「不是重复」把状态改回 todo（服务端随之清掉标记）
 * - 哪些任务是本任务的重复：每行带提出人
 * - 两样都没有时只留「标为重复…」：搜任务选原任务，PATCH duplicate_of_issue_id（状态同时改成 cancelled）
 * 已被别人标为重复的任务不能再标（服务端拦），这时不显示入口。
 */
import { Copy } from 'lucide-react';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { toast } from '@/lib/toast';

import { decodeTeamError, teamApi } from '../../api';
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
  const [open, setOpen] = useState(false);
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

  const mark = async (original: TeamIssue) => {
    setOpen(false);
    try {
      await onChange({ duplicate_of_issue_id: original.id });
    } catch (e) {
      toast.error(decodeTeamError(e).message);
    }
  };

  const { duplicate_of: original, duplicates } = data;
  return (
    <section className="border-t border-[var(--border-default)] px-4 py-3" aria-label={t('relations.duplicates')}>
      <div className="mb-1 flex items-center gap-1">
        <h2 className="flex-1 text-xs font-medium text-[var(--text-secondary)]">
          {t('relations.duplicates')}
          {duplicates.length > 0 && <span className="ml-1 text-[var(--text-tertiary)]">{duplicates.length}</span>}
        </h2>
        {!original && duplicates.length === 0 && (
          <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
              <button
                type="button"
                className="flex h-6 items-center gap-1 rounded-md px-1.5 text-xs text-[var(--text-tertiary)] hover:bg-sidebar-item-hover hover:text-[var(--text-primary)]"
              >
                <Copy className="h-3.5 w-3.5" />
                {t('relations.markDuplicate')}
              </button>
            </PopoverTrigger>
            <PopoverContent align="end" className="z-[10001] w-72 p-1">
              <p className="px-2 pb-1 pt-0.5 text-xs text-[var(--text-tertiary)]">{t('relations.markDuplicateHint')}</p>
              <IssueSearchList spaceId={issue.space_id} excludeIds={[issue.id]} onPick={(o) => void mark(o)} />
            </PopoverContent>
          </Popover>
        )}
      </div>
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
        row(d, <ActorAvatar name={catalog.actorName(d.creator_type, d.creator_id) || '?'} type={d.creator_type} />),
      )}
      {!original && duplicates.length === 0 && (
        <p className="text-xs text-[var(--text-tertiary)]">{t('relations.noDuplicates')}</p>
      )}
    </section>
  );
}

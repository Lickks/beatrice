/**
 * 「改动记录」页签（第 26 项，参照 Paperclip agent_config_revisions）：谁在什么时候把哪项配置从什么改成什么，新的在上。
 * 数字员工经工具改的标「数字员工经工具修改」，带去那个任务、看那次执行记录；指令这类长文本点开看逐行差异；
 * 环境变量、MCP 只显示键名和加了 / 删了 / 改了；读取环境变量的值单独一种图标。
 */
import { ArrowUpRight, Bot, ChevronDown, ChevronRight, FolderOpen, KeyRound, PencilLine, ScrollText } from 'lucide-react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../api';
import { RunTranscriptDialog } from '../issues/detail/ExecutionLog';
import type { TeamRun } from '../issues/types';
import { teamPath } from '../nav';
import { teamQueryClient } from '../query/client';
import { employeeRevisionsOptions } from '../query/pageQueries';
import { TAB_BODY } from './EmployeeTabs';
import { formatValue, isLongText, keyChanges, lineDiff, type EmployeeRevision } from './revisions';

/** `new` 是 `{title, workspace}` 或 `{title, host, dir}`（控制面 `record_workspace_event`） */
function workspaceText(rev: EmployeeRevision, t: (key: string, opts?: Record<string, unknown>) => string): string {
  if (rev.action === 'workspace_open') return t('revisions.workspaceOpen');
  const where = (rev.new ?? {}) as { title?: string; workspace?: string; host?: string; dir?: string };
  const location = where.host ? `${where.host}:${where.dir ?? ''}` : (where.workspace ?? '');
  // SSH 主机那条的名字就是主机名，位置里已经有了
  const target = where.title && where.title !== location && where.title !== where.host ? `${where.title} · ${location}` : location;
  return t(rev.action === 'workspace_dir' ? 'revisions.workspaceDir' : 'revisions.workspaceTerminal', { target });
}

export function RevisionsTab({ employeeId, spaceId }: { employeeId: string; spaceId: string }) {
  const { t } = useTranslation('teamEmployees');
  const query = useInfiniteQuery(employeeRevisionsOptions(spaceId, employeeId), teamQueryClient);
  const [openError, setOpenError] = useState('');
  const [transcript, setTranscript] = useState<TeamRun | null>(null);
  // 新记录事件到来时缓存规则失效，已翻开的几页一起重取
  const rows = useMemo<EmployeeRevision[] | null>(() => query.data?.pages.flatMap((p) => p.revisions) ?? null, [query.data]);
  const error = openError || (query.error ? decodeTeamError(query.error).message : '');

  /** 连点几条时只认最后一次点的那条：先发的后回来不能盖掉后发的 */
  const openSeq = useRef(0);
  const openRun = (runId: string) => {
    const seq = ++openSeq.current;
    setOpenError('');
    teamApi
      .get<TeamRun>(`/team/v1/runs/${encodeURIComponent(runId)}`)
      .then((run) => seq === openSeq.current && setTranscript(run))
      .catch((e) => seq === openSeq.current && setOpenError(decodeTeamError(e).message));
  };

  return (
    <div className={TAB_BODY}>
      <section className={cn(SETTINGS_CARD_CLASS, 'px-4 py-3.5')} aria-label={t('tabs.history')}>
        <h2 className="text-14 font-medium text-[var(--settings-section-title)]">{t('tabs.history')}</h2>
        <p className="mt-0.5 text-12 text-[var(--text-secondary)]">{t('revisions.hint')}</p>
        {error && <p className="mt-2 text-13 text-[var(--error-fg)]">{error}</p>}
        {rows === null ? (
          !error && <p className="mt-3 text-13 text-[var(--text-secondary)]">{t('common.loading')}</p>
        ) : rows.length === 0 ? (
          <p className="mt-3 text-13 text-[var(--text-secondary)]">{t('revisions.empty')}</p>
        ) : (
          <ol className="mt-2 flex flex-col divide-y divide-[var(--settings-theme-card-border)]">
            {rows.map((rev) => (
              <RevisionRow key={rev.id} rev={rev} spaceId={spaceId} onOpenRun={openRun} />
            ))}
          </ol>
        )}
        {query.hasNextPage && (
          <Button variant="secondary" size="sm" compact className="mt-2 self-start" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
            {t('revisions.loadMore')}
          </Button>
        )}
      </section>
      <RunTranscriptDialog run={transcript} onClose={() => setTranscript(null)} />
    </div>
  );
}

function RevisionRow({ rev, spaceId, onOpenRun }: { rev: EmployeeRevision; spaceId: string; onOpenRun: (runId: string) => void }) {
  const { t, i18n } = useTranslation('teamEmployees');
  const { t: tc } = useTranslation();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const label = (key: string) => {
    if (key.startsWith('effort.')) return tc(`effortLevels.${key.slice(7)}`, { defaultValue: key.slice(7) });
    if (key.startsWith('access.')) return t(key);
    return t(key === 'on' || key === 'off' ? `common.${key}` : `revisions.${key}`);
  };
  const envRead = rev.action === 'env_read';
  // 工位（ADR-0028）：「谁进来过 / 进了哪个目录 / 在哪开了终端」，没有新旧值
  const workspaceOpen = rev.action === 'workspace_open' || rev.action === 'workspace_dir' || rev.action === 'workspace_terminal';
  const byEmployee = rev.actor_type === 'employee';
  const keys = keyChanges(rev);
  // 头像只记了指纹，新旧值对用户没有意义，只写「修改了头像」
  const avatar = rev.field === 'avatar';
  const long = !keys && !envRead && !workspaceOpen && !avatar && isLongText(rev);
  const when = new Date(rev.created_at).toLocaleString(i18n.language, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const Icon = envRead ? KeyRound : workspaceOpen ? FolderOpen : byEmployee ? Bot : PencilLine;
  const issue = rev.run?.issue_id;

  return (
    <li className="flex gap-3 py-2.5 text-13" data-revision-field={rev.field} data-revision-action={rev.action}>
      <Icon size={15} strokeWidth={1.8} className={cn('mt-0.5 shrink-0', envRead || workspaceOpen ? 'text-[var(--warning-fg)]' : 'text-[var(--text-secondary)]')} aria-hidden />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="font-medium text-[var(--text-primary)]">{rev.actor_name || t('revisions.system')}</span>
          {byEmployee && (
            <span className="rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-11 text-[var(--text-secondary)]">{t('revisions.byEmployee')}</span>
          )}
          <span className="text-[var(--text-secondary)]">
            {envRead
              ? t('revisions.envRead')
              : workspaceOpen
                ? workspaceText(rev, t)
                : t('revisions.changed', { field: t(`revisions.fields.${rev.field}`, { defaultValue: rev.field }) })}
          </span>
          <span className="ml-auto shrink-0 text-12 text-[var(--text-tertiary)]">{when}</span>
        </div>
        {envRead && <KeyList label={t('revisions.keys')} keys={((rev.new ?? {}) as { keys?: string[] }).keys ?? []} />}
        {keys && (
          <div className="flex flex-col gap-0.5">
            <KeyList label={t('revisions.added')} keys={keys.added} />
            <KeyList label={t('revisions.removed')} keys={keys.removed} />
            <KeyList label={t('revisions.modified')} keys={keys.changed} />
          </div>
        )}
        {!envRead && !workspaceOpen && !avatar && !keys && !long && (
          <p className="break-words text-[var(--text-primary)]">
            <span className="text-[var(--text-secondary)] line-through">{formatValue(rev, rev.old, label)}</span>
            <span className="mx-1.5 text-[var(--text-tertiary)]">→</span>
            <span>{formatValue(rev, rev.new, label)}</span>
          </p>
        )}
        {long && (
          <>
            <button
              type="button"
              onClick={() => setOpen((v) => !v)}
              aria-expanded={open}
              className="inline-flex items-center gap-1 self-start text-12 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              {open ? t('revisions.hideDiff') : t('revisions.showDiff')}
            </button>
            {open && <TextDiff before={String(rev.old ?? '')} after={String(rev.new ?? '')} />}
          </>
        )}
        {rev.run && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-12">
            {issue && (
              <button
                type="button"
                onClick={() => navigate(teamPath(spaceId, `issues/${encodeURIComponent(issue)}`))}
                className="inline-flex min-w-0 items-center gap-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline"
              >
                <ArrowUpRight size={12} className="shrink-0" />
                <span className="truncate">{[rev.run.issue_identifier, rev.run.issue_title].filter(Boolean).join(' ')}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => onOpenRun(rev.run!.id)}
              className="inline-flex items-center gap-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline"
            >
              <ScrollText size={12} className="shrink-0" />
              {t('revisions.openRun')}
            </button>
          </div>
        )}
      </div>
    </li>
  );
}

function KeyList({ label, keys }: { label: string; keys: string[] }) {
  if (keys.length === 0) return null;
  return (
    <p className="flex flex-wrap items-center gap-1.5 text-12">
      <span className="text-[var(--text-secondary)]">{label}</span>
      {keys.map((k) => (
        <code key={k} className="rounded bg-[var(--surface-chip)] px-1.5 py-0.5 font-mono text-[var(--text-primary)]">
          {k}
        </code>
      ))}
    </p>
  );
}

function TextDiff({ before, after }: { before: string; after: string }) {
  return (
    <pre className="max-h-[420px] overflow-auto rounded-lg border border-[var(--settings-theme-card-border)] bg-[var(--surface-chip)] py-1.5 font-mono text-12 leading-[1.6]">
      {lineDiff(before, after).map((line, i) => (
        <div
          key={i}
          data-diff={line.kind}
          className={cn(
            'whitespace-pre-wrap break-words px-3',
            line.kind === 'add' && 'bg-[var(--success-bg)] text-[var(--success-fg)]',
            line.kind === 'del' && 'bg-[var(--error-bg)] text-[var(--error-fg)]',
            line.kind === 'same' && 'text-[var(--text-secondary)]',
          )}
        >
          {line.kind === 'add' ? '+ ' : line.kind === 'del' ? '- ' : '  '}
          {line.text || ' '}
        </div>
      ))}
    </pre>
  );
}

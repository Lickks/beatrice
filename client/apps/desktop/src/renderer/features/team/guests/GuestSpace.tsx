import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation, useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';
import { toast } from '@/lib/toast';
import { useAuth } from '@/contexts/AuthContext';

import { decodeTeamError, qs, teamApi } from '../api';
import { LoadFailed, SkeletonDetail } from '../components/LoadStates';
import { useTeamEvents } from '../events';
import { teamPath } from '../nav';
import { teamQueryClient } from '../query/client';
import type { TeamSpace, TeamSpacesState } from '../useTeamSpaces';
import { ModeSwitcher } from '../ModeSwitcher';
import { teamMode } from '../modeStore';

interface GuestIssue {
  id: string;
  identifier: string;
  title: string;
  status: string;
}

interface GuestIssueDetail extends GuestIssue {
  description: string;
  subscribed: boolean;
  comments: { id: string; content: string; author: string; created_at: string }[];
}

export function GuestSpace({ space, spaces }: { space: TeamSpace; spaces: TeamSpacesState }) {
  const { t } = useTranslation('teamSpaces');
  const navigate = useNavigate();
  const { dataOwnerId } = useAuth();
  const { pathname } = useLocation();
  const issueId = pathname.match(/\/issues\/([^/]+)$/)?.[1] ?? '';
  const projectId = pathname.match(/\/projects\/([^/]+)$/)?.[1] ?? '';
  const projectsPath = teamPath(space.id, 'projects');
  const base = `/team/v1/spaces/${encodeURIComponent(space.id)}/guest`;
  const key = ['team', 'guest', space.id, dataOwnerId] as const;
  const [query, setQuery] = useState('');
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [showNotices, setShowNotices] = useState(false);
  const projects = useQuery({ queryKey: [...key, 'projects'], queryFn: () =>
    teamApi.get<{ id: string; title: string; description: string }[]>(`${base}/projects`) }, teamQueryClient);
  const issues = useQuery({ queryKey: [...key, 'issues', projectId, query], enabled: !issueId, queryFn: () =>
    teamApi.get<GuestIssue[]>(`${base}/issues${qs({ project_id: projectId, q: query })}`) }, teamQueryClient);
  const detail = useQuery({ queryKey: [...key, 'detail', issueId], enabled: !!issueId,
    queryFn: () => teamApi.get<GuestIssueDetail>(`${base}/issues/${issueId}`) }, teamQueryClient);
  const notices = useQuery({ queryKey: [...key, 'notices'], queryFn: () =>
    teamApi.get<{ id: string; issue_id: string; title: string; read: boolean }[]>(`${base}/notices`) }, teamQueryClient);

  useEffect(() => setComment(''), [issueId]);
  useTeamEvents((event) => {
    if (event.type === 'reset' || (event.space_id === space.id && event.type.startsWith('guest:'))) {
      void teamQueryClient.invalidateQueries({ queryKey: key });
    }
  });

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      await teamQueryClient.invalidateQueries({ queryKey: key });
    } catch (error) {
      toast.error(decodeTeamError(error).message);
    } finally {
      setBusy(false);
    }
  };

  const issue = detail.isError ? null : detail.data;
  const selected = projects.data?.find((row) => row.id === projectId);
  const unread = notices.isError ? 0 : notices.data?.filter((notice) => !notice.read).length ?? 0;

  return (
    <div className="flex h-full min-h-0 w-full flex-col overflow-auto p-5 text-sm">
      <header className="mb-5 flex flex-wrap items-center gap-3">
        <Link to={projectsPath} className="max-w-full truncate text-base font-semibold">{space.name}</Link>
        <span className="text-muted-foreground">{t('roles.guest')}</span>
        <Button size="sm" variant="secondary" aria-pressed={showNotices} onClick={() => setShowNotices((on) => !on)}>
          {t('guest.notifications')}{unread ? ` (${unread})` : ''}
        </Button>
        <ModeSwitcher compact current={teamMode(space.id)} state={spaces} />
      </header>
      {showNotices && <section className="mb-4 grid gap-1 rounded border border-[var(--border-default)] p-3">
        {notices.isError ? <LoadFailed message={t('guest.loadFailed')} onRetry={() => void notices.refetch()} />
          : notices.data?.length ? notices.data.map((notice) => (
            <button type="button" className="truncate rounded p-1.5 text-left hover:bg-sidebar-item-hover" key={notice.id}
              onClick={() => {
                navigate(teamPath(space.id, `issues/${encodeURIComponent(notice.issue_id)}`));
                setShowNotices(false);
                if (!notice.read) void act(() => teamApi.post(`${base}/notices/${encodeURIComponent(notice.id)}/read`));
              }}>{notice.title}</button>
          )) : <p className="text-muted-foreground">{t('guest.noNotices')}</p>}
      </section>}
      {issueId ? (
        <>
          <Link to={projectsPath} className="mb-3 text-muted-foreground hover:underline">{t('guest.projects')}</Link>
          {detail.isError ? <LoadFailed message={t('guest.loadFailed')} onRetry={() => void detail.refetch()} />
            : !issue ? <SkeletonDetail /> : (
              <section className="max-w-4xl">
                <h1 className="break-words text-xl font-semibold">{issue.identifier} {issue.title}</h1>
                <p className="my-3 whitespace-pre-wrap break-words">{issue.description}</p>
                <Button size="sm" variant="secondary" disabled={busy}
                  onClick={() => void act(() => teamApi.put(`${base}/issues/${issueId}/subscription`, { subscribed: !issue.subscribed }))}>
                  {t(issue.subscribed ? 'guest.unsubscribe' : 'guest.subscribe')}
                </Button>
                <ul className="my-4 divide-y divide-[var(--border-default)]">
                  {issue.comments.map((entry) => (
                    <li key={entry.id} className="py-3">
                      <p className="mb-1 text-xs text-muted-foreground">{entry.author || t('guest.employee')}</p>
                      <p className="whitespace-pre-wrap break-words">{entry.content}</p>
                    </li>
                  ))}
                </ul>
                <Textarea aria-label={t('guest.comment')} placeholder={t('guest.comment')} value={comment} onChange={setComment}
                  maxLength={10000} rows={3} />
                <Button size="sm" variant="cta" className="mt-2" disabled={busy || !comment.trim()}
                  onClick={() => void act(async () => {
                    await teamApi.post(`${base}/issues/${issueId}/comments`, { content: comment });
                    setComment('');
                  })}>{t('guest.send')}</Button>
              </section>
            )}
        </>
      ) : projects.isError ? <LoadFailed message={t('guest.loadFailed')} onRetry={() => void projects.refetch()} /> : (
        <>
          <nav aria-label={t('guest.projects')} className="mb-4 flex flex-wrap gap-2">
            <Link to={projectsPath} aria-current={!projectId ? 'page' : undefined}
              className="rounded border border-[var(--border-default)] px-3 py-1.5">{t('guest.projects')}</Link>
            {projects.data?.map((project) => (
              <Link key={project.id} to={teamPath(space.id, `projects/${encodeURIComponent(project.id)}`)}
                aria-current={project.id === projectId ? 'page' : undefined}
                className="max-w-full truncate rounded border border-[var(--border-default)] px-3 py-1.5">{project.title}</Link>
            ))}
          </nav>
          {selected?.description && <p className="mb-3 whitespace-pre-wrap break-words">{selected.description}</p>}
          <Input ariaLabel={t('guest.search')} placeholder={t('guest.search')} value={query} onChange={setQuery}
            maxLength={256} className="mb-3 w-full max-w-md" />
          {issues.isError ? <LoadFailed message={t('guest.loadFailed')} onRetry={() => void issues.refetch()} />
            : !issues.data ? <SkeletonDetail /> : (
              <ul className="divide-y divide-[var(--border-default)]">
                {issues.data.map((item) => (
                  <li key={item.id}>
                    <Link to={teamPath(space.id, `issues/${encodeURIComponent(item.id)}`)}
                      className="flex min-w-0 items-center gap-2 rounded py-2 hover:bg-sidebar-item-hover">
                      <span className="shrink-0 text-muted-foreground">{item.identifier}</span>
                      <span className="truncate">{item.title}</span>
                    </Link>
                  </li>
                ))}
                {!issues.data.length && <li className="py-2 text-muted-foreground">{t('guest.noIssues')}</li>}
              </ul>
            )}
        </>
      )}
    </div>
  );
}

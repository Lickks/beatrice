import { GitMerge } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { TeamIssue } from './types';

export function IssueMergeRequests({ issue }: { issue: TeamIssue }) {
  const { t } = useTranslation('teamVcs');
  const requests = issue.merge_requests?.filter((pr) => /^https?:\/\//i.test(pr.html_url));
  if (!requests?.length) return null;
  return (
    <span className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-1 px-1 text-xs text-[var(--text-secondary)]">
      {requests.map((pr) => (
        <button key={pr.id} type="button" className="inline-flex items-center gap-1 rounded px-1 hover:bg-[var(--surface-hover)]"
          title={pr.title} aria-label={`!${pr.number} · ${t(`pr.state.${pr.state}`)}`}
          onClick={(event) => {
            event.stopPropagation();
            void window.electronAPI.openExternal(pr.html_url);
          }}>
          <GitMerge size={12} />
          <span>!{pr.number}</span>
          <span className="hidden xl:inline">{t(`pr.state.${pr.state}`)}</span>
        </button>
      ))}
    </span>
  );
}

/**
 * 在收件箱右侧嵌任务详情：直接渲染任务详情页组件，用嵌套路由把 issueId 作为路由参数交给它。
 * 顶部一行任务编号、标题和「在任务页打开」，任务详情页未就绪时也能看到是哪条任务、跳过去。
 */
import { ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Route, Routes, useLocation, useNavigate } from 'react-router-dom';

import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { cn } from '@/lib/utils';

import { teamPath, useTeamSpaceId } from '../nav';
import { IssueDetailPage } from '../pages/IssueDetailPage';

export function IssueDetailEmbed({
  issueId,
  identifier,
  title,
}: {
  issueId: string;
  identifier?: string | null;
  title?: string | null;
}) {
  const { t } = useTranslation('teamInbox');
  const navigate = useNavigate();
  const spaceId = useTeamSpaceId();
  const { pathname } = useLocation();
  const base = pathname.replace(/\/+$/, '');
  const isMac = window.electronAPI?.platform === 'darwin';
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div
        className={cn(
          'flex h-9 shrink-0 items-center gap-2 border-b border-[var(--border-default)] px-4 text-13',
          !isMac && 'pr-36',
        )}
        style={WINDOW_DRAG_STYLE}
      >
        {identifier && <span className="shrink-0 text-muted-foreground">{identifier}</span>}
        <span className="min-w-0 flex-1 truncate">{title}</span>
        <button
          type="button"
          onClick={() => navigate(teamPath(spaceId, `issues/${encodeURIComponent(issueId)}`))}
          className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-12 text-muted-foreground hover:bg-sidebar-item-hover hover:text-foreground"
          style={WINDOW_NO_DRAG_STYLE}
        >
          <ExternalLink size={13} />
          {t('detail.open_issue')}
        </button>
      </div>
      <div className="flex min-h-0 flex-1">
        <Routes location={`${base}/${encodeURIComponent(issueId)}`}>
          <Route path=":issueId" element={<IssueDetailPage />} />
        </Routes>
      </div>
    </div>
  );
}

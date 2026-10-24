/**
 * 在收件箱右侧嵌任务详情：直接渲染任务详情页组件，用嵌套路由把 issueId 作为路由参数交给它；
 * 详情页头部右侧多一个「在任务页打开」。
 */
import { ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Route, Routes, useLocation, useNavigate } from 'react-router-dom';

import { teamPath, useTeamSpaceId } from '../nav';
import { IssueDetailPage } from '../pages/IssueDetailPage';

export function IssueDetailEmbed({ issueId }: { issueId: string }) {
  const { t } = useTranslation('teamInbox');
  const navigate = useNavigate();
  const spaceId = useTeamSpaceId();
  const { pathname } = useLocation();
  const base = pathname.replace(/\/+$/, '');
  const open = (
    <button
      type="button"
      onClick={() => navigate(teamPath(spaceId, `issues/${encodeURIComponent(issueId)}`))}
      className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-12 text-muted-foreground hover:bg-sidebar-item-hover hover:text-foreground"
    >
      <ExternalLink size={13} />
      {t('detail.open_issue')}
    </button>
  );
  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <Routes location={`${base}/${encodeURIComponent(issueId)}`}>
        <Route path=":issueId" element={<IssueDetailPage extraActions={open} />} />
      </Routes>
    </div>
  );
}

import { Filter, Layers, MoreHorizontal } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { TruncatedTooltip } from '@/components/ui/truncated-tooltip';
import { qs, teamApi } from '../api';
import { NAV_ROW_ACTIVE_CLASS, NAV_ROW_CLASS } from '../NavBits';
import { teamPath } from '../nav';
import { teamQueryClient } from '../query/client';
import { savedViewKeys, savedViewsOptions } from '../query/pageQueries';
import { teamTimezone } from '../timezone';
import { BUILTIN_VIEWS } from './builtinViews';
import { useCanManageView } from './SavedViews';

interface Counts {
  builtin: Record<string, number>;
  saved: Record<string, number>;
}

export function SidebarViews({ spaceId, visible }: { spaceId: string; visible: boolean }) {
  const { t } = useTranslation('team');
  const tv = useTranslation('teamIssueViews').t;
  const location = useLocation();
  const navigate = useNavigate();
  const canManage = useCanManageView();
  const options = savedViewsOptions(spaceId, 'all');
  const { data: views = [] } = useQuery({ ...options, enabled: !!spaceId && visible }, teamQueryClient);
  const timezone = teamTimezone();
  const { data: counts } = useQuery({
    queryKey: [...savedViewKeys.counts(spaceId), timezone],
    queryFn: () => teamApi.get<Counts>('/team/v1/spaces/' + encodeURIComponent(spaceId) + '/issue-views/counts' + qs({ tz: timezone })),
    enabled: !!spaceId && visible,
  }, teamQueryClient);

  const rows = [
    ...BUILTIN_VIEWS.map(({ key, page, icon }) => ({
      key, page, icon, title: t(`search.builtinViews.${key}`), count: counts?.builtin?.[key], editable: false,
    })),
    ...views.map((view) => ({
      key: view.id,
      page: `${view.config.scope === 'my' ? 'my-issues' : 'issues'}?view=${encodeURIComponent(view.id)}`,
      icon: Layers,
      title: view.name,
      count: counts?.saved?.[view.id],
      editable: canManage(view),
    })),
  ];
  return rows.map(({ key, page, icon: Icon, title, count, editable }) => {
    const path = teamPath(spaceId, page);
    const current = location.pathname + location.search === path;
    return (
      <div className="group/view-row relative" key={key}>
        <TruncatedTooltip content={title} side="right">
          <Link
            to={path}
            aria-current={current ? 'page' : undefined}
            className={cn(NAV_ROW_CLASS, current && NAV_ROW_ACTIVE_CLASS)}
          >
            <Icon size={15} className="shrink-0" aria-hidden />
            <span className="min-w-0 flex-1 truncate">{title}</span>
            {count !== undefined && (
              <span className={cn('shrink-0 text-xs tabular-nums text-[var(--sidebar-list-muted)]',
                editable && 'group-focus-within/view-row:opacity-0 group-hover/view-row:opacity-0')}>
                {count}
              </span>
            )}
          </Link>
        </TruncatedTooltip>
        {editable && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={tv('viewActions', { name: title })}
                className="absolute right-2 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded bg-sidebar-item-hover opacity-0 focus-visible:opacity-100 group-hover/view-row:opacity-100 data-[state=open]:opacity-100"
              >
                <MoreHorizontal size={14} />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => navigate(path, { state: { editSavedView: key } })}>
                <Filter size={14} className="mr-2" />
                {tv('editView')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
    );
  });
}

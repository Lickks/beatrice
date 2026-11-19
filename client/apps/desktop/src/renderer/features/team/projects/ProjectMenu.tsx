/** 项目的「⋮」菜单（重命名项目 / 置顶项目 / 删除项目）：项目列表每一行和项目详情页头用同一份，列表行右键弹出的也是它（传 `ctx`），说法照 Solo 侧栏项目菜单。 */
import { EllipsisVertical, FolderInput, Link2 } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { MENU_ITEM_CLASS } from '@/features/cc-agent/sidebar/menuStyles';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';

import { TeamTip } from '../components/TeamTip';
import type { ContextMenuState } from '../components/contextMenu';
import { copyTitleAsLink, teamTitleLink } from '../components/titleLink';
import { teamApi } from '../api';
import { teamQueryClient } from '../query/client';
import { projectKeys } from '../query/queries';
import { ProjectFolderDialog, useProjectFolders } from './folders';
import type { TeamProject } from './model';

export function ProjectMenu({
  pinned,
  project,
  spaceId = '',
  onRename,
  onTogglePin,
  onDelete,
  archived,
  onToggleArchive,
  deleting,
  className,
  ctx,
}: {
  pinned: boolean;
  project?: TeamProject;
  spaceId?: string;
  onRename: () => void;
  onTogglePin: () => void;
  /** 没权限删除就不给 */
  onDelete?: () => void;
  archived?: boolean;
  onToggleArchive?: () => void;
  deleting?: boolean;
  className?: string;
  ctx?: ContextMenuState;
}) {
  const { t } = useTranslation('teamProjects');
  const { data: folders = [] } = useProjectFolders(spaceId);
  const [creating, setCreating] = useState(false);

  function move(folderId: string | null) {
    if (!project) return;
    void teamApi.patch(`/team/v1/projects/${project.id}`, { folder_id: folderId }).then(() =>
      teamQueryClient.invalidateQueries({ queryKey: projectKeys.all(spaceId) }),
    (error: Error) => toast.error(error.message));
  }

  const dialog = creating && project && <ProjectFolderDialog spaceId={spaceId} projectId={project.id} onClose={() => setCreating(false)} />;
  const items = (
    <>
      <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={() => setTimeout(onRename)}>
        {t('action.rename')}
      </DropdownMenuItem>
      <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={onTogglePin}>
        {pinned ? t('action.unpin') : t('action.pin')}
      </DropdownMenuItem>
      {project && (
        <>
          <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={() => void copyTitleAsLink(project.title, teamTitleLink('projects', spaceId, project.id))
            .then(() => toast.success(t('action.titleLinkCopied')), () => toast.error(t('action.titleLinkFailed')))}>
            <Link2 size={14} /> {t('action.copyTitleLink')}
          </DropdownMenuItem>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger className={MENU_ITEM_CLASS}><FolderInput size={14} /> {t('folder.move')}</DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="min-w-40 max-w-72">
              {project.folder_id && <DropdownMenuItem onSelect={() => move(null)}>{t('folder.root')}</DropdownMenuItem>}
              {folders.filter((folder) => folder.id !== project.folder_id).map((folder) => (
                <DropdownMenuItem key={folder.id} title={folder.name} onSelect={() => move(folder.id)}>
                  <span className="min-w-0 truncate">{folder.name}</span>
                </DropdownMenuItem>
              ))}
              <DropdownMenuItem onSelect={() => setTimeout(() => setCreating(true))}>{t('folder.new')}</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </>
      )}
      {onToggleArchive && (
        <DropdownMenuItem className={MENU_ITEM_CLASS} disabled={deleting} onSelect={onToggleArchive}>
          {t(archived ? 'action.restoreProject' : 'action.archiveProject')}
        </DropdownMenuItem>
      )}
      {onDelete && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem className={MENU_ITEM_CLASS} disabled={deleting} onSelect={onDelete}>
            {t(deleting ? 'action.deletingProject' : 'action.deleteProject')}
          </DropdownMenuItem>
        </>
      )}
    </>
  );
  if (ctx) return <>{ctx.menu(items, { className: 'min-w-[160px]' })}{dialog}</>;
  return (
    <>
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <TeamTip text={t('page.rowMenu')}>
          <button
            type="button"
            aria-label={t('page.rowMenu')}
            className={cn('flex size-7 items-center justify-center rounded text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]', className)}
          >
            <EllipsisVertical size={14} strokeWidth={2} />
          </button>
        </TeamTip>
      </DropdownMenuTrigger>
      {/* 关菜单不把焦点还给 ⋮，不然「重命名项目」刚出来的输入框会立刻失焦 */}
      <DropdownMenuContent align="end" className="min-w-[160px]" onCloseAutoFocus={(e) => e.preventDefault()}>
        {items}
      </DropdownMenuContent>
    </DropdownMenu>
    {dialog}
    </>
  );
}

/** 项目的「⋮」菜单（重命名项目 / 置顶项目 / 归档 / 删除项目）：项目列表每一行和项目详情页头用同一份，列表行右键弹出的也是它（传 `ctx`），说法照 Solo 侧栏项目菜单。 */
import { EllipsisVertical } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { MENU_ITEM_CLASS } from '@/features/cc-agent/sidebar/menuStyles';
import { cn } from '@/lib/utils';

import { TeamTip } from '../components/TeamTip';
import type { ContextMenuState } from '../components/contextMenu';

export function ProjectMenu({
  pinned,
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
  const items = (
    <>
      <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={() => setTimeout(onRename)}>
        {t('action.rename')}
      </DropdownMenuItem>
      <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={onTogglePin}>
        {pinned ? t('action.unpin') : t('action.pin')}
      </DropdownMenuItem>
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
  if (ctx) return ctx.menu(items, { className: 'min-w-[160px]' });
  return (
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
  );
}

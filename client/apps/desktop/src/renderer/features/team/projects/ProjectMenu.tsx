/** 项目的「⋮」菜单（重命名项目 / 置顶项目 / 删除项目）：项目列表每一行和项目详情页头用同一份，说法照 Solo 侧栏项目菜单。 */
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

export function ProjectMenu({
  pinned,
  onRename,
  onTogglePin,
  onDelete,
  className,
}: {
  pinned: boolean;
  onRename: () => void;
  onTogglePin: () => void;
  /** 没权限删除就不给 */
  onDelete?: () => void;
  className?: string;
}) {
  const { t } = useTranslation('teamProjects');
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={t('page.rowMenu')}
          title={t('page.rowMenu')}
          className={cn('rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]', className)}
        >
          <EllipsisVertical size={14} strokeWidth={2} />
        </button>
      </DropdownMenuTrigger>
      {/* 关菜单不把焦点还给 ⋮，不然「重命名项目」刚出来的输入框会立刻失焦 */}
      <DropdownMenuContent align="end" className="min-w-[160px]" onCloseAutoFocus={(e) => e.preventDefault()}>
        <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={() => setTimeout(onRename)}>
          {t('action.rename')}
        </DropdownMenuItem>
        <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={onTogglePin}>
          {pinned ? t('action.unpin') : t('action.pin')}
        </DropdownMenuItem>
        {onDelete && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={onDelete}>
              {t('action.deleteProject')}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Team 页面骨架：46px 标题行（窗口拖拽区）+ 内容区 + 可选右侧栏。
 *
 *   <TeamPage title={issue.title} actions={<Button/>} aside={<IssueProperties issue={issue} />}>
 *     ...正文
 *   </TeamPage>
 *
 * `aside` 给了就在右侧放一个固定宽度、可滚动的属性面板（任务详情的属性栏就用它）。
 */
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { cn } from '@/lib/utils';

export function TeamPage({
  title,
  actions,
  aside,
  children,
}: {
  title: ReactNode;
  actions?: ReactNode;
  aside?: ReactNode;
  children?: ReactNode;
}) {
  // Windows 的 min/max/close 浮在右上角（TeamLayout），标题行给它让位。
  const isMac = window.electronAPI?.platform === 'darwin';
  return (
    <div className="flex h-full min-w-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
        <header
          className={cn(
            // 导航收起时左上角的侧栏 / 菜单按钮浮在这里，--team-chrome-inset 由 TeamLayout 给出让位宽度。
            'flex h-[46px] shrink-0 items-center gap-2 border-b border-[var(--border-default)] pl-[calc(1rem+var(--team-chrome-inset,0px))] pr-4',
            !isMac && !aside && 'pr-36',
          )}
          style={WINDOW_DRAG_STYLE}
        >
          <h1 className="min-w-0 flex-1 truncate text-sm font-medium">{title}</h1>
          {actions && (
            <div className="flex shrink-0 items-center gap-1" style={WINDOW_NO_DRAG_STYLE}>
              {actions}
            </div>
          )}
        </header>
        <div className="min-h-0 flex-1 overflow-auto">{children}</div>
      </div>
      {aside && (
        <aside className="flex w-[320px] shrink-0 flex-col border-l border-[var(--border-default)]">
          <div className="h-[46px] shrink-0" style={WINDOW_DRAG_STYLE} />
          <div className="min-h-0 flex-1 overflow-auto">{aside}</div>
        </aside>
      )}
    </div>
  );
}

/** 占位页正文，由各项替换成真实页面。 */
export function TeamPlaceholder() {
  const { t } = useTranslation('team');
  return <p className="p-6 text-sm text-muted-foreground">{t('placeholder')}</p>;
}

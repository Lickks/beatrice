/**
 * Team 页面骨架：46px 标题行（窗口拖拽区）+ 内容区 + 可选右侧栏。
 *
 *   <TeamPage title={issue.title} actions={<Button/>} aside={<IssueProperties issue={issue} />}>
 *     ...正文
 *   </TeamPage>
 *
 * `aside` 给了就在右侧放一个固定宽度、可滚动的属性面板（任务详情的属性栏就用它）。
 * 列表页传 `icon`（和可选的 `count`）时页头照 Solo 自动化页：68px 高、图标 + 大标题 + 灰色计数。
 * 页面宽度不到 ASIDE_WIDE_PAGE 时属性栏收窄（默认 240px）；不到 ASIDE_MIN_PAGE 时收起，标题行右侧给一个「属性」开关，
 * 打开后浮在正文右侧，正文盖一层遮罩，点遮罩收回。收件箱这种「列表 + 详情」在常见窗口宽度下也能直接看到属性和执行日志。
 * 属性栏没打开时 `asideBadge` 在「属性」开关上标红点（栏里有出错的东西）；`asideOpenRequest` 每变一次就把属性栏打开。
 */
import { PanelRight, type LucideIcon } from 'lucide-react';
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { cn } from '@/lib/utils';

const ASIDE_WIDE_PAGE = 1000;
const ASIDE_MIN_PAGE = 760;

const AsideDockedContext = createContext(true);

/** 属性栏收起（没常驻在右侧）时才渲染 children，比如任务详情标题下的紧凑属性条 */
export function WhenAsideHidden({ children }: { children: ReactNode }) {
  return useContext(AsideDockedContext) ? null : <>{children}</>;
}

export function TeamPage({
  title,
  icon: Icon,
  count,
  pane = true,
  actions,
  aside,
  asideCollapseKey,
  asideMinPage = ASIDE_MIN_PAGE,
  asideWidePage = ASIDE_WIDE_PAGE,
  asideNarrowWidth = 240,
  asideBadge = false,
  asideOpenRequest,
  children,
}: {
  title: ReactNode;
  icon?: LucideIcon;
  count?: ReactNode;
  /** 主栏（标题行 + 正文）垫 team-pane 底，开壁纸时正文读得清；默认开，所有 Team 页一个底 */
  pane?: boolean;
  actions?: ReactNode;
  aside?: ReactNode;
  /** 给了就在宽窗口也常驻「属性」开关，手动收起的状态按这个键记在本机 */
  asideCollapseKey?: string;
  /** 页面宽度不到它时属性栏收进标题行的「属性」开关；正文本身要宽（如看板）的页面调大 */
  asideMinPage?: number;
  /** 页面宽度到它时属性栏 320px，不到时收窄成 asideNarrowWidth */
  asideWidePage?: number;
  asideNarrowWidth?: number;
  /** 属性栏没打开时在「属性」开关上标红点，提示栏里有要看的问题（如项目资源拉取失败） */
  asideBadge?: boolean;
  /** 每变一次（非 0）就打开属性栏：放得下就常驻（并记住），放不下就浮出来 */
  asideOpenRequest?: number;
  children?: ReactNode;
}) {
  // Windows 的 min/max/close 浮在右上角（TeamLayout），标题行给它让位。
  const isMac = window.electronAPI?.platform === 'darwin';
  const { t } = useTranslation('team');
  const rootRef = useRef<HTMLDivElement>(null);
  const [pageWidth, setPageWidth] = useState(Number.POSITIVE_INFINITY);
  const [asideOpen, setAsideOpen] = useState(false);
  useEffect(() => {
    const el = rootRef.current;
    if (!aside || !el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([entry]) => setPageWidth(entry.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, [aside]);
  const [hidden, setHidden] = useState(() => {
    try {
      return Boolean(asideCollapseKey) && localStorage.getItem(asideCollapseKey!) === '1';
    } catch {
      return false;
    }
  });
  const fits = Boolean(aside) && pageWidth >= asideMinPage;
  const docked = fits && !hidden;
  const showToggle = Boolean(aside) && (!fits || Boolean(asideCollapseKey));
  const toggleAside = () => {
    if (!fits) return setAsideOpen((v) => !v);
    setHidden((v) => {
      try {
        localStorage.setItem(asideCollapseKey!, v ? '0' : '1');
      } catch {
        /* 存不了就只在本次生效 */
      }
      return !v;
    });
  };
  useEffect(() => {
    if (!asideOpenRequest) return;
    if (!fits) return setAsideOpen(true);
    setHidden(false);
    try {
      if (asideCollapseKey) localStorage.setItem(asideCollapseKey, '0');
    } catch {
      /* 存不了就只在本次生效 */
    }
  }, [asideOpenRequest]); // eslint-disable-line react-hooks/exhaustive-deps
  const asideShown = fits ? docked : asideOpen;
  const asideWidth = pageWidth >= asideWidePage ? 320 : asideNarrowWidth;
  return (
    // 标题行横跨正文和属性栏（照 Multica），属性栏从标题行下面开始，不再顶到窗口按钮旁
    <div ref={rootRef} className={cn('flex h-full min-w-0 flex-1 flex-col', pane && 'team-pane')}>
      {/* 列表页头照 Solo：Windows 上窗口按钮单独一行标题栏，页头在它下面（mac 由页头自己承担拖拽） */}
      {Icon && !isMac && <div className="h-[46px] shrink-0" style={WINDOW_DRAG_STYLE} />}
      <header
        className={cn(
          // 导航收起时左上角的侧栏 / 菜单按钮浮在这里，--team-chrome-inset 由 TeamLayout 给出让位宽度。
          'flex shrink-0 items-center border-b',
          Icon
            ? cn('min-h-[68px] gap-3 border-[var(--cmd-palette-border)] py-4 pr-6', isMac ? 'pl-[calc(1.5rem+var(--team-chrome-inset,0px))]' : 'pl-6')
            : 'h-[46px] gap-2 border-[var(--border-default)] pl-[calc(1rem+var(--team-chrome-inset,0px))] pr-4',
          !isMac && !Icon && 'pr-36',
        )}
        style={WINDOW_DRAG_STYLE}
      >
        {Icon ? (
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <Icon size={18} strokeWidth={1.75} className="shrink-0 text-[var(--settings-section-desc)]" />
            <div className="flex min-w-0 items-baseline gap-2.5">
              <h1 className="truncate text-lg font-medium leading-none text-[var(--msg-assistant-text)]">{title}</h1>
              {count != null && (
                <span className="shrink-0 text-xs leading-none text-[var(--cmd-palette-item-meta)]">{count}</span>
              )}
            </div>
          </div>
        ) : (
          <h1 className="min-w-0 flex-1 truncate text-sm font-medium">{title}</h1>
        )}
        {(actions || showToggle) && (
          <div className="flex shrink-0 items-center gap-1" style={WINDOW_NO_DRAG_STYLE}>
            {actions}
            {showToggle && (
              <button
                type="button"
                aria-pressed={asideShown}
                onClick={toggleAside}
                className={cn(
                  'relative flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
                  asideShown && 'bg-[var(--surface-hover)] text-foreground',
                )}
              >
                <PanelRight size={14} strokeWidth={1.8} />
                {t('settings.properties')}
                {asideBadge && !asideShown && (
                  <span
                    aria-hidden
                    data-testid="aside-badge"
                    className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-[var(--error-fg)]"
                  />
                )}
              </button>
            )}
          </div>
        )}
      </header>
      <div className="relative flex min-h-0 flex-1">
        <div className="min-h-0 min-w-0 flex-1 overflow-auto [scrollbar-gutter:stable]">
          <AsideDockedContext.Provider value={!aside || docked}>{children}</AsideDockedContext.Provider>
        </div>
        {aside && !fits && asideOpen && (
          <div
            aria-hidden
            data-testid="aside-scrim"
            className="modal-scrim absolute inset-0 z-10"
            onClick={() => setAsideOpen(false)}
          />
        )}
        {aside && !fits && asideOpen && (
          <aside className="absolute inset-y-0 right-0 z-20 flex w-[320px] flex-col overflow-auto border-l border-[var(--border-default)] bg-[var(--surface)] shadow-lg">
            {aside}
          </aside>
        )}
        {docked && (
          <aside className="flex shrink-0 flex-col overflow-auto border-l border-[var(--border-default)]" style={{ width: asideWidth }}>
            {aside}
          </aside>
        )}
      </div>
    </div>
  );
}

/** 占位页正文，由各项替换成真实页面。 */
export function TeamPlaceholder() {
  const { t } = useTranslation('team');
  return <p className="p-6 text-sm text-muted-foreground">{t('placeholder')}</p>;
}

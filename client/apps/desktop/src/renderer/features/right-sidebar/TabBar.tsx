/**
 * TabBar — RSB 内容级 chrome(36px 单条),只装 tab pills + 「+」(+ Win 端右端 maximize / 折叠)。
 *
 * 平台行为分歧:
 * - Mac 端(showWindowControls=false):RSB 顶上还有一条 50px chrome 由 RightSidebar 自己画,
 *   maximize / 折叠按钮走 MainLayout 浮层钉在窗口右上角。TabBar 内右端**完全空**。
 * - Win 端(showWindowControls=true):RSB 没有顶 50px chrome,本 TabBar 就是第一行;
 *   maximize / 折叠按钮**渲染在 TabBar 内右端**,与 tab pills + 「+」共占同一条 chrome。
 *
 * 布局:
 *   左侧 tab pills (30px 高,顶部 8px 圆角,底部贴 TabBar 底边)+「+」按钮(24×24)
 *   右侧 [Win only] maximize-2(28×28) + panel-right-close(28×28)
 *   tab pill 底齐(items-end),控件垂直居中(各自 items-center wrapper)。
 *
 * 拖窗:整条横条 drag region;tabs / 「+」 / 控件个个 no-drag(允许点击)。
 *
 * Phase 1 状态:Maximize 按钮 onClick 仅占位,Phase 6 真接行为。Tab kind → 图标 / 标题
 * i18n key 用 record 映射;Phase 2+ 改为从 plugin registry 取。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Bot,
  FolderTree,
  Globe,
  Terminal,
  GitPullRequestArrow,
  UsersRound,
  ListTodo,
  MessagesSquare,
  Plus,
  Puzzle,
  X,
  Maximize2,
  Minimize2,
  PanelRightClose,
  PictureInPicture2,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { SortableList } from '@/components/sidebar/SortableList';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { cn } from '@/lib/utils';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { AddTabDropdown } from './AddTabDropdown';
import { getTabKind, hydrateTabState } from './registry';
import type { BuiltinTabKindId, TabKindId, TabState } from './types';

interface TabBarProps {
  tabs: TabState[];
  activeTabId: string | null;
  sessionId?: string | null;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
  onReorder: (orderedIds: string[]) => void;
  onAdd: (kind: TabKindId) => void;
  /**
   * 是否在 TabBar 右端渲染 maximize + 折叠按钮。
   * - Mac false:控件走 MainLayout 浮层
   * - Win true:控件在本 TabBar 内
   */
  showWindowControls: boolean;
  /** Maximize 按钮 onClick(仅 showWindowControls=true 时使用)。Phase 6 真接行为。 */
  onMaximize?: () => void;
  /** 关闭整个 RSB 的 toggle(仅 showWindowControls=true 时使用)。 */
  onCloseSidebar?: () => void;
  /** maximize 当前态(Phase 6)— 用来切换按钮图标 Maximize2 ↔ Minimize2,
   *  让用户视觉上知道按一下是"退出最大化"。 */
  isMaximized?: boolean;
  /** Tab pill 右键菜单 "关闭其他":保留传入 tabId,关掉其它所有。 */
  onCloseOthers?: (keepTabId: string) => void;
  /** Tab pill 右键菜单 "关闭所有"。 */
  onCloseAll?: () => void;
  /** 「在新窗口中打开侧边栏」(开偏好 + 弹出子窗口);仅 showWindowControls=true
   *  (Win 端)时渲染在 maximize 左侧。Mac 端按钮走 MainLayout 浮层。
   *  Windows 主窗口展开态同时传入 onCloseSidebar,折叠按钮归属本 TabBar;
   *  折叠后再由聊天区角上的 chip 提供展开入口。 */
  onDetach?: () => void;
  /** 本条横带是否作为**窗口**拖拽区(B3):主窗口内嵌形态传 false —— 空白处是
   *  "拖面板"手势面(窗口拖拽区收不到鼠标事件,二者物理互斥;拖窗走左栏顶行);
   *  detached 子窗口等其它宿主不传,默认 true 维持经典拖窗行为。 */
  chromeWindowDrag?: boolean;
  /** 见 TabStripProps.extraTabs —— 工作区终端页签组，与 RSB 页签同一行。 */
  extraTabs?: React.ReactNode;
  /** 见 TabStripProps.overview —— 页签总览入口，钉在本行最左端。 */
  overview?: React.ReactNode;
}

interface TabStripProps {
  tabs: TabState[];
  activeTabId: string | null;
  sessionId?: string | null;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
  onReorder: (orderedIds: string[]) => void;
  onAdd: (kind: TabKindId) => void;
  onCloseOthers?: (keepTabId: string) => void;
  onCloseAll?: () => void;
  className?: string;
  /**
   * pill 视觉变体:
   * - 'flush'(默认,Win 36px TabBar):浏览器式贴底 tab —— rounded-t + 三边
   *   border,底边与宿主栏 border-b 相接,依赖 items-end 底对齐。
   * - 'chip'(Mac 合并顶栏):垂直居中的浮动 chip —— 完整圆角 + 四边 border,
   *   pills /「+」/ 右侧浮层按钮全部落在宿主栏同一水平中线(对齐 Codex;
   *   贴底样式在 50px 高栏里与居中控件错位 10px,是拆成两个变体的原因)。
   */
  pillVariant?: 'flush' | 'chip';
  /**
   * 「+」按钮 wrapper 的高度类,调用方必须传**定高**(TabBar 传 `h-[36px]`、
   * Mac 合并顶栏传 `h-[30px]` = pill 高)。不要传 `h-full`:TabStrip 根节点
   * 高度由内容驱动,百分比高度会退化成 auto,items-center 的垂直对齐随之失效。
   */
  addButtonWrapperClassName?: string;
  addButtonClassName?: string;
  /**
   * 追加在 RSB 页签之后、**同一个横滑容器里**的页签组（当前是工作区终端）。
   *
   * 走「追加节点」而不是把终端伪装成 `TabState` 混进 `tabs`：终端归工作区、RSB
   * 页签归会话，两者是两个 store、两种排序域。混进同一个 SortableList 会让拖动
   * 跨域，还得伪造 state 去骗 plugin 接口；追加节点只共用同一行与同一横滑容器，
   * 排序各自独立。
   */
  extraTabs?: React.ReactNode;
  /**
   * 页签总览入口（那个 ▾）—— 放在**本行最左端、横滑容器之外**。
   *
   * 位置由 strip 固定而不是调用方塞：它是「从一堆页签里挑一个」的入口，页签横向
   * 滚动时它不该跟着滚走（ZCode 同款布局 `[▾] [tabs 可横滑] [+]`）。传空则不占位。
   */
  overview?: React.ReactNode;
}

const KIND_ICON: Record<BuiltinTabKindId, LucideIcon> = {
  'file-browser': FolderTree,
  'web-browser': Globe,
  terminal: Terminal,
  review: GitPullRequestArrow,
  'orca-workers': UsersRound,
  'side-chat': MessagesSquare,
  subagents: Bot,
  'background-tasks': ListTodo,
  'resource-usage': Activity,
};

const KIND_LABEL_KEY: Record<BuiltinTabKindId, string> = {
  'file-browser': 'rightSidebar.tabs.kinds.fileBrowser',
  'web-browser': 'rightSidebar.tabs.kinds.browser',
  terminal: 'rightSidebar.tabs.kinds.terminal',
  review: 'rightSidebar.tabs.kinds.review',
  'orca-workers': 'rightSidebar.tabs.kinds.collaboration',
  'side-chat': 'rightSidebar.tabs.kinds.sideChat',
  subagents: 'rightSidebar.tabs.kinds.subagents',
  'background-tasks': 'rightSidebar.tabs.kinds.backgroundTasks',
  'resource-usage': 'rightSidebar.tabs.kinds.resourceUsage',
};

/**
 * DB(right_sidebar_tabs.kind)是自由文本:更新的版本 / 并行的 dev 分支可能写入
 * 本版本不认识的 kind,编译期的 TabKindId 联合约束不了库里的历史数据。
 * 这两个 helper 是渲染前的运行时兜底 —— 未知 kind 显示通用图标 + 「未知标签页」,
 * pill 照常可关闭,body 侧由 RightSidebarShell 的 placeholder 兜底。
 * (2026-07-09 事故:dev 分支写入 kind='orca-workers',release 端
 *  KIND_ICON[kind] 取到 undefined 渲染 <undefined/> → React #130 全屏崩溃。)
 */
export function iconForTabKind(kind: TabKindId): LucideIcon {
  return (KIND_ICON as Partial<Record<string, LucideIcon>>)[kind] ?? Puzzle;
}

export function labelKeyForTabKind(kind: TabKindId): string {
  // 插件页签的意识被停用/卸下(plugin 已注销)时,pill 兜底显示「插件面板」
  // 而非「未知标签页」——kind 前缀本身就能识别它是谁的地盘。
  if (kind.startsWith('ghost:')) return 'rightSidebar.tabs.kinds.ghostPanel';
  return (
    (KIND_LABEL_KEY as Partial<Record<string, string>>)[kind] ?? 'rightSidebar.tabs.kinds.unknown'
  );
}

function scrollTabIntoContainerView(container: HTMLElement | null, tab: HTMLElement | null): void {
  if (!container || !tab) return;
  const containerRect = container.getBoundingClientRect();
  const tabRect = tab.getBoundingClientRect();
  const padding = 16;

  if (tabRect.left < containerRect.left + padding) {
    container.scrollTo({
      left: container.scrollLeft + tabRect.left - containerRect.left - padding,
      behavior: 'smooth',
    });
    return;
  }
  if (tabRect.right > containerRect.right - padding) {
    container.scrollTo({
      left: container.scrollLeft + tabRect.right - containerRect.right + padding,
      behavior: 'smooth',
    });
  }
}

export function TabBar({
  tabs,
  activeTabId,
  sessionId,
  onActivate,
  onClose,
  onReorder,
  onAdd,
  showWindowControls,
  onMaximize,
  onCloseSidebar,
  isMaximized,
  onCloseOthers,
  onCloseAll,
  onDetach,
  chromeWindowDrag = true,
  extraTabs,
  overview,
}: TabBarProps) {
  const { t } = useTranslation();

  return (
    <div
      data-testid="right-sidebar-tab-bar"
      // 拖面板换位(B3):主窗口内嵌形态(chromeWindowDrag=false)下,Tab 条空白处
      // 是"拖面板"手势面;detached 子窗口等宿主维持窗口拖拽区。
      data-panel-drag-handle=""
      className="relative flex h-[36px] shrink-0 flex-none items-end justify-between border-b border-[var(--border-default)] bg-[var(--panel-bg)] px-2"
      style={{ WebkitAppRegion: chromeWindowDrag ? 'drag' : 'no-drag' } as React.CSSProperties}
    >
      <TabStrip
        tabs={tabs}
        activeTabId={activeTabId}
        sessionId={sessionId}
        onActivate={onActivate}
        onClose={onClose}
        onReorder={onReorder}
        onAdd={onAdd}
        onCloseOthers={onCloseOthers}
        onCloseAll={onCloseAll}
        addButtonWrapperClassName="h-[36px]"
        addButtonClassName="mt-[3px]"
        extraTabs={extraTabs}
        overview={overview}
      />

      {/* Right: window controls. 仅 showWindowControls=true(Win 端)时渲染;
          Mac 端 maximize / 折叠走 MainLayout 浮层,本块不在场,TabBar 右端完全空。
          垂直居中(items-center)而非 end —— 避开 tab pill 底齐对齐. */}
      {showWindowControls && (
        <div
          className="flex h-full shrink-0 items-center gap-0.5"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          {onDetach && (
            <ChromeIconButton
              aria-label={t('rightSidebar.tabs.controls.detachAria')}
              title={t('rightSidebar.tabs.controls.detachAria')}
              onClick={onDetach}
            >
              <PictureInPicture2 size={14} />
            </ChromeIconButton>
          )}
          {onMaximize && (
            <ChromeIconButton
              aria-label={t(
                isMaximized
                  ? 'rightSidebar.tabs.controls.restoreAria'
                  : 'rightSidebar.tabs.controls.maximizeAria',
              )}
              onClick={onMaximize}
            >
              {isMaximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            </ChromeIconButton>
          )}
          {onCloseSidebar && (
            <ChromeIconButton
              aria-label={t('rightSidebar.tabs.controls.closeAria')}
              onClick={onCloseSidebar}
            >
              <PanelRightClose size={15} />
            </ChromeIconButton>
          )}
        </div>
      )}
    </div>
  );
}

export function TabStrip({
  tabs,
  activeTabId,
  sessionId = null,
  onActivate,
  onClose,
  onReorder,
  onAdd,
  onCloseOthers,
  onCloseAll,
  className,
  pillVariant = 'flush',
  addButtonWrapperClassName,
  addButtonClassName,
  extraTabs,
  overview,
}: TabStripProps) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const tabsScrollRef = useRef<HTMLDivElement | null>(null);
  const addButtonWrapperRef = useRef<HTMLDivElement | null>(null);
  const existingKinds = useMemo(() => new Set<TabKindId>(tabs.map((t) => t.kind)), [tabs]);
  // 右键菜单状态:虚拟 trigger 在 rect 位置弹 DropdownMenu(跟 FileTreeView 同款做法,
  // 同时间只可能一个右键菜单打开,统一在 TabStrip 顶层管理避免每 pill 一份实例)。
  const [contextMenu, setContextMenu] = useState<{
    pos: { x: number; y: number };
    tabId: string;
  } | null>(null);
  const closeContextMenu = () => setContextMenu(null);

  // 溢出渐变遮罩:只在对应侧**真的有溢出**时才启用那一侧的 fade。
  // 历史坑(2026-07-01):全量常开的 fade-mask 会把首尾 active pill 的 1px border
  // 裁掉,所以被移除过 —— 现在按侧按需开,无溢出侧不加 mask,border 完好;
  // 有溢出侧 pill 本来就被裁在滚动口外,fade 只是把生硬的切边变柔和。
  // 用 mask-image(基于 alpha)而非叠色块:透出的是宿主栏自己的背景,
  // light / dark / 任意扩展主题天然正确,不需要针对主题取色。
  const [edgeFade, setEdgeFade] = useState({ left: false, right: false });
  const updateEdgeFade = useCallback(() => {
    const el = tabsScrollRef.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setEdgeFade((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);
  useEffect(() => {
    const el = tabsScrollRef.current;
    if (!el) return;
    updateEdgeFade();
    el.addEventListener('scroll', updateEdgeFade, { passive: true });
    // 页签溢出时把竖向滚轮折成横向滚动。容器是 `scrollbar-hide`（滚动条不可见），
    // 而 Chromium 不会自己把滚轮翻译成横向滚动 —— 不接这一步，真溢出时除了触控板
    // 横滑 / Shift+滚轮就没别的够得着的方式（用户实测：页签被裁一半，看着像"显示不全"）。
    // 只在自己这一侧确实还有余量时接管；已到两端就不 preventDefault，让事件照常
    // 冒给外层（否则会把面板自身的滚动在边界处吃掉）。横向手势 / Shift 组合一律
    // 让给浏览器原生处理。
    const onWheel = (event: WheelEvent) => {
      if (event.shiftKey || event.deltaY === 0 || event.deltaX !== 0) return;
      const max = el.scrollWidth - el.clientWidth;
      if (max <= 0) return;
      const next = el.scrollLeft + event.deltaY;
      if ((event.deltaY < 0 && el.scrollLeft <= 0) || (event.deltaY > 0 && el.scrollLeft >= max)) {
        return;
      }
      el.scrollLeft = next;
      event.preventDefault();
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    // jsdom 无 ResizeObserver(仓库同款 guard,见 RolePillDropdown / ReviewTabBody)。
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateEdgeFade) : null;
    ro?.observe(el);
    return () => {
      el.removeEventListener('scroll', updateEdgeFade);
      el.removeEventListener('wheel', onWheel);
      ro?.disconnect();
    };
  }, [updateEdgeFade]);
  // tabs 增删改变 scrollWidth,但不触发容器自身 resize —— 单独驱动一次重算。
  useEffect(() => {
    updateEdgeFade();
  }, [tabs, updateEdgeFade]);
  const fadeMaskImage =
    edgeFade.left || edgeFade.right
      ? `linear-gradient(to right, ${
          edgeFade.left ? 'transparent 0, black 24px' : 'black 0'
        }, ${edgeFade.right ? 'black calc(100% - 24px), transparent 100%' : 'black 100%'})`
      : undefined;

  return (
    <div
      data-testid="right-sidebar-tab-strip"
      className={cn(
        'relative flex min-w-0 flex-1 gap-1',
        pillVariant === 'chip' ? 'items-center' : 'items-end',
        className,
      )}
    >
      {/* drag/no-drag 口径:no-drag 只挖在真正可交互的元素上(tabs scroll 容器、
          「+」wrapper),TabStrip 根节点不整体 no-drag —— 根是 flex-1,tabs 少时
          「+」右侧的大片空白仍归宿主栏的 drag region,保证 Mac 合并顶栏 / Win
          TabBar 的空白区都能拖动窗口(Codex 同款:整条 drag、按钮挖洞)。 */}
      {/* tabs scroll 容器 +「+」按钮并排,共同占据左半。
          布局口径(2026-09-18 定,照 ZCode 侧栏页签条的形状):
            - scroll 容器**不被撑满**(`min-w-0`,不加 flex-1):页签装得下时它的宽度
              就是页签总宽,「+」因此紧贴最右那个页签;装不下才被收缩,里面的行随之
              拿到确定宽度、页签开始分摊。两种状态在临界点连续,不会跳。
            - scroll 容器与「+」是**兄弟节点**:「+」shrink-0,页签真溢出了它也不被
              推走。以前记的"「+」放容器里会被 overflow/mask 砍掉 dropdown"已不成立
              —— dropdown 现在 portal 到 body(fixed + rAF 跟踪 anchor),不受裁剪。
            - 垂直对齐随 pillVariant:flush 用 items-end(pill 底边贴宿主栏底边,
              chrome 风格),chip 用 items-center(与宿主栏其它控件同一中线)。 */}
      {/* 页签总览入口（▾）—— 钉在最左端、横滑容器之外：它是「从一堆页签里挑一个」
          的入口，跟着页签一起滚走就没意义了。空槽时不占位。 */}
      {overview}
      <div
        ref={tabsScrollRef}
        // 横滑容器**按内容宽**待着（`min-w-0` + 默认的 `flex: 0 1 auto`）：页签装得下
        // 时它的宽度就是页签总宽，「+」因此紧贴最右那个页签；装不下才被收缩，里面的
        // 行随之拿到一个确定宽度、页签开始分摊，分到底还没完才由本容器横滑。
        // 曾经给它加过 `flex-1`（对齐 ZCode 的 `flex-1 overflow-x-auto`），那是错的：
        // 它永远占满整行，页签少时「+」被顶到面板最右端（用户报的回退）。ZCode 那条
        // `flex-1` 之所以成立，是因为它的「+」在横滑容器**里面**、随页签一起滚。
        className="min-w-0 overflow-x-auto scrollbar-hide"
        style={
          {
            WebkitAppRegion: 'no-drag',
            // 保留 scroll padding 作为键盘/触控滚动的浏览器提示;active pill 的
            // 程序滚动只调整本容器 scrollLeft,避免滚动外层 RSB chrome。
            scrollPaddingInline: 16,
            // side-aware 溢出渐变(见上方 edgeFade 注释);无溢出时不设 mask。
            WebkitMaskImage: fadeMaskImage,
            maskImage: fadeMaskImage,
          } as React.CSSProperties
        }
      >
        {/* **一整条弹性行**：RSB 页签与终端页签在这条行里是**同类 flex item**，一起
            分摊宽度、一起收窄。所以两边的分组容器都是 `contents`（不生成盒子），
            页签直接成为这条行的子项 —— 分组只是 DOM 归属（两个排序域、两个 store），
            不该在布局上再切一刀。
            分组各自为政时无法正确分摊：实测（3 个 RSB + 5 个终端）会给出一组
            "RSB 被挤到 0 宽、终端保持自然宽、前者的页签照样画在后者身上"的重叠，
            正是用户截图里那团糊在一起的字。 */}
        <div
          className={cn(
            'flex w-full gap-1',
            pillVariant === 'chip' ? 'items-center' : 'items-end',
          )}
        >
          <SortableList
            items={tabs}
            getId={(tab) => tab.id}
            onReorder={onReorder}
            reducedMotion={reducedMotion}
            // 整个 tab 标题区都可拖,靠 fallbackTolerance 区分普通 click 与拖动;
            // 只有关闭按钮显式 data-no-drag,避免用户想关 tab 时误起拖拽。
            filter="input, textarea, select, a, [data-no-drag]"
            // `contents`：不生成盒子，各槽位直接成为上面那条弹性行的子项（理由见上）。
            className="contents"
            // 每个页签的槽位:可伸缩,下限 60px、上限 144px。页签多了先一起变窄
            // (标题渐隐/截断),每格窄到 60px 才溢出这一行去滚 —— 这是 ZCode 侧栏
            // 页签条的规则(`flex-[1_1_9.75rem] min-w-15 max-w-39`,译为 156/60/156;
            // 上限这里仍取 144px,与页签自身原来的上限一致,不为了对齐而把常用态加宽)。
            rowClassName="right-sidebar-tab-sortable-row min-w-[3.75rem] max-w-36"
            renderItem={(tab) => (
              <TabPill
                tab={tab}
                active={tab.id === activeTabId}
                pillVariant={pillVariant}
                sessionId={sessionId}
                fallbackLabel={t(labelKeyForTabKind(tab.kind))}
                t={t}
                onActivate={() => onActivate(tab.id)}
                onClose={() => onClose(tab.id)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setContextMenu({ pos: { x: e.clientX, y: e.clientY }, tabId: tab.id });
                }}
                scrollContainerRef={tabsScrollRef}
                closeAriaLabel={t('rightSidebar.tabs.tabCloseAria')}
              />
            )}
          />
          {/* 终端页签组 —— 非空时才占位（没有终端的会话不该多出一段空白）。 */}
          {extraTabs}
        </div>
      </div>
      {/* 「+」按钮 wrapper:scroll 容器外、shrink-0 永远可见。dropdown portal 到
          body(fixed 定位,以本 wrapper 为 anchor),不被面板 overflow-hidden 切。 */}
      <div
        ref={addButtonWrapperRef}
        className={cn('relative flex shrink-0 items-center', addButtonWrapperClassName)}
        style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
      >
        <button
          type="button"
          aria-label={t('rightSidebar.tabs.addAria')}
          aria-haspopup="menu"
          aria-expanded={dropdownOpen}
          onClick={() => setDropdownOpen((v) => !v)}
          className={cn(
            'inline-flex h-6 w-6 items-center justify-center rounded-full transition-colors',
            addButtonClassName,
            dropdownOpen
              ? 'bg-[var(--surface-chip)] text-[var(--text-primary)]'
              : 'text-[var(--titlebar-icon)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
          )}
        >
          <Plus size={13} />
        </button>
        {dropdownOpen && (
          <AddTabDropdown
            anchorRef={addButtonWrapperRef}
            onClose={() => setDropdownOpen(false)}
            onSelect={(kind) => {
              onAdd(kind);
              setDropdownOpen(false);
            }}
            existingKinds={existingKinds}
          />
        )}
      </div>

      {/* Tab pill 右键菜单 —— 虚拟 trigger 在右键位置弹 DropdownMenu(跟
          FileTreeView 同款)。"关闭其他" / "关闭所有" 由 Shell 提供 handler。
          只有 tabs > 1 时 "关闭其他" 才有意义,disabled 1 个 tab 场景。 */}
      <DropdownMenu
        open={contextMenu !== null}
        onOpenChange={(open) => {
          if (!open) closeContextMenu();
        }}
      >
        <DropdownMenuTrigger asChild>
          <span
            aria-hidden
            style={{
              position: 'fixed',
              left: contextMenu?.pos.x ?? 0,
              top: contextMenu?.pos.y ?? 0,
              width: 0,
              height: 0,
              pointerEvents: 'none',
            }}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          sideOffset={2}
          className={cn(
            'rounded-xl p-0.5 overflow-hidden',
            'bg-[var(--cmd-palette-bg)]',
            'border border-[var(--cmd-palette-border)]',
            'shadow-[var(--shadow-menu)]',
          )}
        >
          {contextMenu && (
            <>
              <DropdownMenuItem
                onClick={() => {
                  const id = contextMenu.tabId;
                  closeContextMenu();
                  onClose(id);
                }}
                className="h-7 px-2.5 rounded-md text-13 leading-none text-[var(--msg-assistant-text)] focus:bg-[var(--cmd-palette-item-hover)]"
              >
                {t('rightSidebar.tabs.contextMenu.close')}
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={tabs.length <= 1}
                onClick={() => {
                  if (tabs.length <= 1) return;
                  const id = contextMenu.tabId;
                  closeContextMenu();
                  onCloseOthers?.(id);
                }}
                className="h-7 px-2.5 rounded-md text-13 leading-none text-[var(--msg-assistant-text)] focus:bg-[var(--cmd-palette-item-hover)] data-[disabled]:opacity-50"
              >
                {t('rightSidebar.tabs.contextMenu.closeOthers')}
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => {
                  closeContextMenu();
                  onCloseAll?.();
                }}
                className="h-7 px-2.5 rounded-md text-13 leading-none text-[var(--msg-assistant-text)] focus:bg-[var(--cmd-palette-item-hover)]"
              >
                {t('rightSidebar.tabs.contextMenu.closeAll')}
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function TabPill({
  tab,
  active,
  pillVariant,
  sessionId,
  fallbackLabel,
  t,
  onActivate,
  onClose,
  onContextMenu,
  scrollContainerRef,
  closeAriaLabel,
}: {
  tab: TabState;
  active: boolean;
  /** 见 TabStripProps.pillVariant:flush = 贴底三边框 tab,chip = 居中四边框 chip。 */
  pillVariant: 'flush' | 'chip';
  sessionId: string | null;
  fallbackLabel: string;
  t: TFunction;
  onActivate: () => void;
  onClose: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  closeAriaLabel: string;
}) {
  const plugin = getTabKind(tab.kind);
  const FallbackIcon = iconForTabKind(tab.kind);
  const TitleNode = plugin?.TabPillTitle;
  const IconNode = plugin?.TabPillIcon;
  // raw tab.state 可能是 null(Phase 2 旧 tab 没 hydrate)或旧 schema —— 必须先
  // 规范化再喂给 plugin 的 Title/Icon,否则 plugin 内 `state.xxx` 直接 NPE。
  // 走 store 持久化时是 raw,展示前由 hydrateTabState 兜底 / 校正。
  const hydratedState = hydrateTabState(plugin, tab.state);
  // active 变成 true 时(用户点了该 tab 或加新 tab 自动 active 它)滚到本容器视口里。
  // 只调整 tabs 横向滚动容器,避免浏览器把右栏外层 chrome 一起滚动。
  const pillRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!active) return;
    scrollTabIntoContainerView(scrollContainerRef.current, pillRef.current);
  }, [active, scrollContainerRef]);
  return (
    <TabPillShell
      pillRef={pillRef}
      active={active}
      pillVariant={pillVariant}
      // 宽度交给外层槽位（SortableList 的 rowClassName）：pill 填满它、不再自己
      // 定宽（基类的 `w-auto max-w-36` 在这里被覆盖）。这样"页签该多宽"只有一处
      // 判据，弹性槽位一改，pill 跟着走。
      className="w-full min-w-0 max-w-none"
      icon={
        IconNode ? (
          <IconNode state={hydratedState} sessionId={sessionId} active={active} />
        ) : (
          <FallbackIcon size={13} />
        )
      }
      title={TitleNode ? <TitleNode state={hydratedState} sessionId={sessionId} active={active} t={t} /> : fallbackLabel}
      onActivate={onActivate}
      onClose={onClose}
      onContextMenu={onContextMenu}
      closeAriaLabel={closeAriaLabel}
      closeVisibility={pillVariant === 'flush' ? 'hover' : 'always'}
      // 标题装不下时右缘渐隐而不是打省略号（ZCode 口径）。省略号正好落在 × 的让位区
      // 里，会跟渐隐叠成一段认不出的糊字 —— 页签挤窄时「浏…」比「浏览」难认得多。
      fadeTitle
      middleClickCloses
    />
  );
}

export interface TabPillShellProps {
  active: boolean;
  /**
   * 见 TabStripProps.pillVariant。终端页签组按宿主传同一个值,这样同一行里的
   * 两类页签圆角 / 底对齐完全一致(这是「页签和终端同级」的字面要求)。
   */
  pillVariant?: 'flush' | 'chip';
  icon: React.ReactNode;
  title: React.ReactNode;
  /** 标题完整文本,落到 `title` 属性 —— 标题被裁短时鼠标悬停仍能看全。 */
  titleText?: string;
  onActivate: () => void;
  onClose: () => void;
  closeAriaLabel: string;
  onContextMenu?: (e: React.MouseEvent) => void;
  /** 中键(滚轮键)关闭 —— 浏览器等多 tab 应用的通用习惯。 */
  middleClickCloses?: boolean;
  /**
   * × 的显形方式:'hover' = 划过才出现(ZCode 终端页签的样子);
   * 'always' = 常驻。RSB 的 flush 页签用 hover、chip 用 always(见原注释)。
   *
   * 两种都是**绝对定位**、不占布局宽度:它跟着标题右端那一小段走,而不是把标题往左挤。
   * 显形由 opacity 控,隐藏时必须同时 pointer-events-none,否则一枚看不见的 × 仍然
   * 可点(尤其现在它盖在标题上,误点范围就落在文字里)。
   */
  closeVisibility?: 'hover' | 'always';
  /**
   * 标题超长时右缘渐隐而不是打省略号(对齐 ZCode 的 mask 做法)。
   *
   * 只在标题**真的被裁**时才上遮罩 —— 遮罩是无条件把右缘 0.5rem 压到透明的,标题没
   * 溢出时那一段就是末字本身:「终端 1」整块才五十来像素,数字正好落在这 0.5rem 里,
   * 于是显示成发虚的灰字(细笔画的中文同样会被压掉一点)。判据靠实测宽度,见
   * `useTitleOverflowMask`。
   *
   * 开了它,标题右端还会按 `--tab-fade-offset` 额外让出一段给绝对定位的 ×（见 TITLE_FADE_STYLE）。
   */
  fadeTitle?: boolean;
  /** pill 本体的额外类 —— 终端页签用它做「按条数均分、越多人越窄」。 */
  className?: string;
  /** 标题之后、× 之前的内容(终端页签用它显示退出码)。 */
  trailing?: React.ReactNode;
  pillRef?: React.Ref<HTMLDivElement>;
  /** pill 本体的 inline style —— 终端页签用它按条数收窄宽度。 */
  style?: React.CSSProperties;
}

/**
 * 一个页签 pill 的外观 —— RSB 页签与工作区终端页签**共用同一份**。
 *
 * 抽出来的动因:终端页签上提到顶层条之后,两类页签并排在同一行,任何一方单独
 * 改样式都会立刻显出不一致(圆角、字号、底对齐、× 的显形方式)。共用一份以后
 * "同级"是结构上的事实,不靠两处手工对齐维持。
 */
export function TabPillShell({
  active,
  pillVariant = 'flush',
  icon,
  title,
  titleText,
  onActivate,
  onClose,
  closeAriaLabel,
  onContextMenu,
  middleClickCloses = false,
  closeVisibility = 'hover',
  fadeTitle = false,
  className,
  trailing,
  pillRef,
  style,
}: TabPillShellProps) {
  const titleRef = useRef<HTMLSpanElement | null>(null);
  const titleOverflow = useTitleOverflowMask(fadeTitle, titleRef);
  const titleFadeOn = fadeTitle && titleOverflow;
  return (
    <div
      ref={pillRef}
      style={style}
      // 与页签总览同一口径的选中标记(见 TabOverview 的 data-active):两处都表示
      // "用户正看着这一个",样式之外也给测试一个可观察的判据。
      data-active={active ? '' : undefined}
      onContextMenu={onContextMenu}
      // auxclick 对所有非主键(中/右键)都会触发,这里只认中键(button === 1);
      // 右键走 onContextMenu 弹菜单,两者互不干扰。
      onAuxClick={
        middleClickCloses
          ? (e) => {
              if (e.button !== 1) return;
              e.preventDefault();
              e.stopPropagation();
              onClose();
            }
          : undefined
      }
      // 抑制 Chromium 在 overflow-x 滚动容器内中键按下触发的 autoscroll(平移光标):
      // 必须在 mousedown 阶段 preventDefault,不影响随后 auxclick 的派发。
      onMouseDown={
        middleClickCloses
          ? (e) => {
              if (e.button === 1) e.preventDefault();
            }
          : undefined
      }
      className={cn(
        // max-w-36(9rem) = ZCode 的 pill 上限：标题再长也封顶，配合标题右缘渐隐。
        //
        // 内边距 / 间距照 ZCode 的 `px-1.5 pr-2 gap-1`（左 6 / 右 8 / 间距 4）。页签最窄
        // 只到 60px，每 1px 都直接决定还剩几个字能显示：原来 px-2.5 + gap-1.5 光固定开销
        // 就 32px，加上常驻占位的 ×（16px）正好把 60px 吃光，页签一挤就只剩一个图标。
        'group relative flex h-[30px] w-auto max-w-36 shrink-0 items-center gap-1 pl-1.5 pr-2 text-12 transition-colors',
        pillVariant === 'chip' ? 'rounded-lg' : 'rounded-t-lg',
        active
          ? cn(
              'border-[var(--border-default)] bg-[var(--surface)] font-medium text-[var(--text-primary)]',
              // flush 只画三边(底边由宿主栏 border-b 补齐,视觉上与内容区相连);
              // chip 悬浮居中,画完整四边框。
              pillVariant === 'chip' ? 'border' : 'border-l border-r border-t',
            )
          : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
        // 标题右缘给 × 让出多少渐隐量。× 不占布局，靠把标题末段压透明来"让位"，
        // 所以 hover 时文字不会重排（ZCode 的 `--tab-fade-offset` 同款做法）。
        // 常驻 ×（chip 变体）等于永远让位。
        closeVisibility === 'always'
          ? '[--tab-fade-offset:1.25rem]'
          : '[--tab-fade-offset:0px] group-hover:[--tab-fade-offset:1.25rem] group-focus-within:[--tab-fade-offset:1.25rem]',
        className,
      )}
    >
      <button
        type="button"
        onClick={onActivate}
        title={titleText}
        className="flex min-w-0 items-center gap-1 max-w-[160px]"
      >
        <span
          className={cn(
            'shrink-0',
            active ? 'text-[var(--text-primary)]' : 'text-[var(--text-tertiary)]',
          )}
        >
          {icon}
        </span>
        <span
          ref={titleRef}
          // 开了 fadeTitle 就走 ZCode 那条「裁掉 + 右缘渐隐」：不打省略号 —— 省略号正好
          // 落在 × 的让位区里，会跟渐隐叠成一段糊字。没开 fadeTitle 的保持省略号。
          className={cn(
            fadeTitle ? 'min-w-0 overflow-hidden whitespace-nowrap' : 'truncate',
          )}
          // 引擎无关的"当前在上遮罩"标记：mask-image 的值带 calc()，jsdom 的样式
          // 解析会整条丢掉（真实 Chromium 正常），只按 style 断言测不出东西。
          data-title-fade={titleFadeOn ? '' : undefined}
          style={titleFadeOn ? TITLE_FADE_STYLE : undefined}
        >
          {title}
        </span>
      </button>
      {trailing}
      <button
        type="button"
        data-no-drag
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
        aria-label={closeAriaLabel}
        className={cn(
          // 绝对定位贴在 pill 右端、垂直居中：不参与布局，标题因此能一路铺到右内边距。
          'absolute top-1/2 right-2 inline-flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded-full text-[var(--text-tertiary)] transition-opacity hover:text-[var(--text-primary)]',
          closeVisibility === 'hover' &&
            'pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100',
        )}
      >
        <X size={10} />
      </button>
    </div>
  );
}

/**
 * 标题右缘渐隐(ZCode 同款)。用 mask-image 而不是叠色块:透出的是宿主栏
 * 自己的背景,亮/暗/任意主题天然正确,不需要针对主题取色。走 inline style 而非
 * Tailwind 任意值类 —— 值里带逗号与 calc(),写在类名里要转义且不可读。
 *
 * 渐隐起点留出 `--tab-fade-offset`(由 pill 按 hover / 常驻 × 设定):× 是绝对定位
 * 浮在标题右端的,让位只能靠把那一小段压透明,不能靠缩窄标题 —— 后者会重排文字。
 */
const TITLE_FADE_STYLE: React.CSSProperties = {
  WebkitMaskImage:
    'linear-gradient(to right, black calc(100% - var(--tab-fade-offset, 0px) - 0.5rem), transparent calc(100% - var(--tab-fade-offset, 0px)))',
  maskImage:
    'linear-gradient(to right, black calc(100% - var(--tab-fade-offset, 0px) - 0.5rem), transparent calc(100% - var(--tab-fade-offset, 0px)))',
};

/**
 * 标题是否真的被裁掉了 —— 决定要不要上渐隐遮罩。
 *
 * 不溢出时不加:遮罩压的是元素最右 0.5rem,而那一段就是末字本身。用实测宽度而不是
 * 让调用方声明"我分配了 flex-1 basis-0",因为声明与实际是否截断是两件事 —— 终端
 * 页签的标题框跟着文字宽度走,声明了也永远不会溢出,却把数字压淡了。
 *
 * jsdom 无布局(scrollWidth/clientWidth 恒 0):此时判为"没溢出",即不遮罩 —— 渲染
 * 结果偏保守(完整文字),不会把测不到的标题误压成灰的。
 */
function useTitleOverflowMask(enabled: boolean, ref: React.RefObject<HTMLElement | null>) {
  const [overflow, setOverflow] = useState(false);
  useEffect(() => {
    if (!enabled) {
      setOverflow(false);
      return;
    }
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      setOverflow((prev) => {
        const next = el.scrollWidth > el.clientWidth;
        return prev === next ? prev : next;
      });
    };
    measure();
    // 面板拖宽 / 页签增删 / 字号变化都会改变是否溢出。
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [enabled, ref]);
  return overflow;
}

function ChromeIconButton({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      {...rest}
      className="inline-flex h-7 w-7 items-center justify-center rounded-full text-[var(--titlebar-icon)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
    >
      {children}
    </button>
  );
}

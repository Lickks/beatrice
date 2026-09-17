/**
 * 工作区终端的页签组 —— 终端上提到宿主页签行之后的那一段。
 *
 * 「终端1 / 终端2 …」直接和 Subagent、文件那些页签并排在同一行，不再有自己的
 * 标题行。因此本组件**不画容器**，只输出页签与它们右边的控件，由调用方塞进宿主的
 * 页签行里：
 *
 *   - 右栏：`RightSidebarShell` → `TabStrip`，与 RSB 页签共用同一个横滑容器；
 *   - 底部：`TerminalDockHost` 自己那条横条。
 *
 * 页签的点击语义由调用方注入（`onActivate`）。两处宿主的区别是"切换"到底意味着
 * 什么：底部横条一直显示终端，点页签只是换 active 那条；右栏顶条上还并排着别的
 * RSB 页签，点终端页签得先把内容区切到终端。把这件事留给宿主判定，本组件只管画。
 *
 * 标题固定按序号（用户口径：就叫「终端1 / 2 / 3」，不写目录名）。序号取**当前位置**，
 * 所以关掉终端1之后原来的终端2会变成终端1 —— 与浏览器页签一致，位置才是用户指代
 * 一条终端时的依据。
 */

import { Plus, Terminal as TerminalIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import type { TerminalDock } from '../../../shared/terminal-bridge';
import { TabPillShell } from '../right-sidebar/TabBar';
import type { WorkspaceTerminalBucket } from './store';
import { TerminalTabsDropdown } from './TerminalTabsDropdown';
import { TerminalDockToggle } from './TerminalDockToggle';

interface Props {
  bucket: WorkspaceTerminalBucket;
  /** 页签视觉变体 —— 跟宿主页签行一致（右栏 flush/chip，底部固定 chip）。 */
  pillVariant: 'flush' | 'chip';
  /**
   * 这一组是不是**当前内容区那一个**。
   *
   * 右栏里终端页签与 RSB 页签并排，组内 `activeTabId` 只说明"这几个终端里看哪条"，
   * 不说明"现在到底在看终端还是在看 Subagent"。两者都高亮会让用户以为是两个选中项
   * （ZCode 的页签行也只有一个是 activ 的）。底部横条恒为 true —— 那里只可能是终端。
   */
  groupActive?: boolean;
  /**
   * 页签被点击。宿主据此把内容区切到这条终端。
   * 已激活的页签也会回调（宿主用它把右栏从别的 RSB 页签切回终端）。
   */
  onActivate: (tabId: string) => void;
  /** 关掉一条终端 —— 会真的杀 PTY（与"收起面板"不同）。 */
  onClose: (tabId: string) => void;
  /** 新建一条。 */
  onAdd: () => void;
  dock: TerminalDock;
  onDockChange: (next: TerminalDock) => void;
  className?: string;
}

/**
 * 一条终端页签的宽度上限 / 下限，以及整组页签的宽度预算。
 *
 * 预算内按条数均分（对齐 ZCode：页签变多时自动变小）。用「预算 ÷ 条数」而不是让
 * flex 自己缩：这一组所在的页签行是 `overflow-x-auto` + `w-max`（为了让页签太多时
 * 横滑而这么写），容器宽度不构成约束，flex-grow/shrink 都拿不到参考宽度；而只给
 * `max-width` 也没用 —— 标题固定是「终端 1」这种短串，永远碰不到上限，条数多了
 * 只会横向排到溢出。给**确定宽度**才是真的要它随条数变小。
 *
 * 下限不是 0 而是「还读得出标题」：一条页签的固定开销是左右内边距 12 + 图标 13 +
 * 图标与标题的间距 6 + 关闭按钮 16 ≈ 47px，「终端 N」本身约 35px，合计 82 ——
 * 取 88 留一点余量。再窄的话标题会被 `truncate` 压成几个像素、整个页签变成看不出
 * 是哪一条的色块（实测 68px 时标题只剩 7px 宽）。到底之后由外层横滑接管。
 *
 * 曲线：1–2 条各 9rem，3 条 8rem，4 条 6rem，5 条及以后 5.5rem 下限。
 */
const MAX_TAB_WIDTH_PX = 144; // 9rem
const MIN_TAB_WIDTH_PX = 88; // 5.5rem
const GROUP_BUDGET_PX = 384; // 24rem

function tabWidthPx(count: number): number {
  const even = Math.floor(GROUP_BUDGET_PX / Math.max(1, count));
  return Math.max(MIN_TAB_WIDTH_PX, Math.min(MAX_TAB_WIDTH_PX, even));
}

export function WorkspaceTerminalTabs({
  bucket,
  pillVariant,
  groupActive = true,
  onActivate,
  onClose,
  onAdd,
  dock,
  onDockChange,
  className,
}: Props) {
  const { t } = useTranslation();
  const activeTabId = bucket.activeTabId ?? bucket.tabs[0]?.id ?? null;

  // 还没 hydrate 完 / 这个工作区没有终端：什么都不画。空的一组不该在别人的页签
  // 行里占出一段空白（没有终端的会话，顶条应与改造前完全一样）。
  if (!bucket.hydrated || bucket.tabs.length === 0) return null;

  const width = tabWidthPx(bucket.tabs.length);

  return (
    <div
      data-testid="workspace-terminal-tabs"
      className={cn('flex min-w-0 shrink-0 items-center gap-1', className)}
    >
      {bucket.tabs.map((tab, index) => {
        const active = groupActive && tab.id === activeTabId;
        const label = t('rightSidebar.terminal.tabOrdinal', { n: index + 1 });
        return (
          <TabPillShell
            key={tab.id}
            active={active}
            pillVariant={pillVariant}
            style={{ width }}
            icon={<TerminalIcon size={13} />}
            title={label}
            titleText={label}
            fadeTitle
            titleClassName="min-w-0"
            // 终端页签不参与 RSB 的右键菜单（那套作用于 RSB tab id），中键关闭也
            // 不支持 —— 一处只有关闭按钮能真的释放 PTY，避免误触杀掉正在跑的任务。
            onActivate={() => onActivate(tab.id)}
            onClose={() => onClose(tab.id)}
            closeAriaLabel={t('rightSidebar.terminal.closeTab')}
            closeVisibility="hover"
            trailing={exitedBadgeState(tab.state) ? <ExitedBadge state={tab.state} /> : null}
          />
        );
      })}
      <button
        type="button"
        aria-label={t('rightSidebar.terminal.new')}
        title={t('rightSidebar.terminal.new')}
        onClick={onAdd}
        className={cn(
          'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition-colors',
          'text-[var(--titlebar-icon)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
        )}
      >
        <Plus size={13} />
      </button>
      <TerminalTabsDropdown
        bucket={bucket}
        activeTabId={activeTabId}
        onActivate={onActivate}
        onClose={onClose}
      />
      <TerminalDockToggle dock={dock} onChange={onDockChange} />
    </div>
  );
}

/** 这条终端的 state 里是否带着退出快照（决定页签上要不要挂退出码徽标）。 */
function exitedBadgeState(state: unknown): boolean {
  if (!state || typeof state !== 'object') return false;
  return Boolean((state as { exited?: unknown }).exited);
}

/**
 * 退出码徽标 —— 只在**失败**退出时出现。
 *
 * 成功退出（码 0）的终端会被自动关掉，页签根本留不到下一次渲染，所以这里只可能
 * 碰到非 0 的情况；带 reason 的是平台按上限回收的，显示成"已回收"而不是数字。
 */
function ExitedBadge({ state }: { state: unknown }) {
  const { t } = useTranslation();
  const exited = (state as { exited?: { code?: number | null; reason?: string | null } }).exited;
  if (!exited) return null;
  const label =
    exited.reason === 'capacity'
      ? t('rightSidebar.terminal.exitedBadgeCapacity')
      : t('rightSidebar.terminal.exitedBadge', { code: exited.code ?? 0 });
  return (
    <span
      data-testid="terminal-exited-badge"
      className="shrink-0 rounded px-1 text-10 leading-4 text-[var(--text-tertiary)]"
    >
      {label}
    </span>
  );
}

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
 *
 * **页签不随条数缩窄**：每条保持自然宽度（标题超 9rem 时右缘渐隐），装不下由外层
 * 横滑容器滚动 —— 对齐 ZCode，它的 pill 就是 `w-auto max-w-36 flex-none shrink-0`，
 * 外面套一个 `overflow-x-auto`。缩窄那条路试过：压到 100px 时标题只剩 27px，
 * 「终端 8」放不下、被截成认不出的碎片；「横着滚一下」比「一排看不出是哪一条的
 * 色块」好得多。
 */

import { Plus, Terminal as TerminalIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import type { TerminalDock } from '../../../shared/terminal-bridge';
import { TabPillShell } from '../right-sidebar/TabBar';
import { TerminalDockToggle } from './TerminalDockToggle';
import type { WorkspaceTerminalBucket } from './store';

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
  /**
   * 新建一条。**不传就不画「+」**。
   *
   * 右栏那条路不传：那一条行的「+」是宿主页签的 AddTabDropdown，菜单里已经有
   * 「终端」一项，再并排一个只有终端的「+」就是同一个动作两个入口（用户口径：
   * 「+应该只有一个」）。底部横条相反 —— 那一条行上没有页签菜单，不给它「+」
   * 就没地方新建终端了。
   */
  onAdd?: () => void;
  /** 当前停靠位置（切换按钮的高亮态）。 */
  dock: TerminalDock;
  /** 换停靠位置：右栏 ↔ 底部。 */
  onDockChange: (next: TerminalDock) => void;
  className?: string;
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

  return (
    <div
      data-testid="workspace-terminal-tabs"
      // `w-max`：整组按内容宽排（外层横滑容器负责滚动），不参与压缩。
      className={cn('flex w-max items-center gap-1', className)}
    >
      {bucket.tabs.map((tab, index) => {
        const active = groupActive && tab.id === activeTabId;
        const label = t('rightSidebar.terminal.tabOrdinal', { n: index + 1 });
        return (
          <TabPillShell
            key={tab.id}
            active={active}
            pillVariant={pillVariant}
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
      {onAdd && (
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
      )}
      {/* 停靠切换 —— 放在页签行**右端**（ZCode 的页签行也是「入口在左、控件在右」）。
          它管的是「面板放哪」，与顶栏那个显隐开关是两件事。 */}
      <span className="ml-1 flex items-center">
        <TerminalDockToggle dock={dock} onChange={onDockChange} />
      </span>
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

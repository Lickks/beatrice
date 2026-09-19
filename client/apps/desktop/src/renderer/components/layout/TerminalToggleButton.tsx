/**
 * 顶层栏的终端开关（纯图标按钮，无选中底色差地显示开/关）。
 *
 * 与 `RightSidebarToggle` 同一规格族，并排放在窗口右上角 —— 「开右栏」和「开底部
 * 终端」是两个同级的入口，放同一处用户才找得到（ZCode 同款：两个开关都在最顶栏）。
 *
 * 两种 footprint：默认 28px 圆角小盒（mac 浮层）；`captionSpacing` 是 Windows 顶栏
 * 专用 —— 46px 宽、36px 高、直角、与 WindowControls 同一个 hover 色，五个按钮连成
 * 一排零间距，图标节奏与 hover 手感跟最小化/最大化/关闭完全一致（ZCode 的 Windows
 * 顶栏同款：它的两个面板开关也吃 `--windows-caption-control-width` 通栏规格）。
 *
 * 图标取 ZCode 的 `SquareTerminal`（方框里一个提示符），不是裸的 `Terminal` ——
 * 它与右栏那个方框系图标同一族，两个开关并排看着才是一套（用户口径：照 ZCode 的
 * 图标与顺序）。
 *
 * 文案只说动作，不提"底部"以外的方位词；`active` 时给选中底色，表明这个面板当前
 * 是开着的。
 */

import { SquareTerminal } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

interface TerminalToggleButtonProps {
  /** 终端当前是否显示（决定 aria 文案与选中底色）。 */
  active: boolean;
  onToggle: () => void;
  /** Windows 顶栏 caption 规格：与窗口控制按钮同 footprint、同 hover（见文件头）。 */
  captionSpacing?: boolean;
}

export function TerminalToggleButton({ active, onToggle, captionSpacing }: TerminalToggleButtonProps) {
  const { t } = useTranslation();
  const label = t(
    active ? 'rightSidebar.terminal.hidePanel' : 'rightSidebar.terminal.showPanel',
  );

  return (
    <button
      type="button"
      className={cn(
        'pointer-events-auto flex items-center justify-center',
        captionSpacing
          ? 'h-9 w-[46px] rounded-none hover:bg-titlebar-control-hover'
          : 'h-7 w-7 rounded-md hover:bg-titlebar-button-hover',
        'text-titlebar-icon transition-colors',
        active && 'bg-[var(--surface)] text-[var(--text-primary)]',
      )}
      onClick={onToggle}
      aria-label={label}
      title={label}
      aria-expanded={active}
    >
      {/* 16 与同排窗口控制按钮的 − / × 同高（Square 的方框撑满显大、故意 14）；
          曾用 15，并排肉眼可见偏小一截。 */}
      <SquareTerminal size={16} />
    </button>
  );
}

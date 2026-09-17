/**
 * 顶层栏的终端开关（纯图标按钮，无选中底色差地显示开/关）。
 *
 * 与 `RightSidebarToggle` 同一规格族（28px / 图标 15 / rounded-md），并排放在窗口
 * 右上角 —— 「开右栏」和「开底部终端」是两个同级的入口，放同一处用户才找得到
 * （ZCode 同款：两个开关都在最顶栏）。
 *
 * 文案只说动作，不提"底部"以外的方位词；`active` 时给选中底色，表明这个面板当前
 * 是开着的。
 */

import { Terminal } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

interface TerminalToggleButtonProps {
  /** 终端当前是否显示（决定 aria 文案与选中底色）。 */
  active: boolean;
  onToggle: () => void;
}

export function TerminalToggleButton({ active, onToggle }: TerminalToggleButtonProps) {
  const { t } = useTranslation();
  const label = t(
    active ? 'rightSidebar.terminal.hidePanel' : 'rightSidebar.terminal.showPanel',
  );

  return (
    <button
      type="button"
      className={cn(
        'pointer-events-auto flex h-7 w-7 items-center justify-center rounded-md',
        'text-titlebar-icon transition-colors hover:bg-titlebar-button-hover',
        active && 'bg-[var(--surface)] text-[var(--text-primary)]',
      )}
      onClick={onToggle}
      aria-label={label}
      title={label}
      aria-expanded={active}
    >
      <Terminal size={15} />
    </button>
  );
}

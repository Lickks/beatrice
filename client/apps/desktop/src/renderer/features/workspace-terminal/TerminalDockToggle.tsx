/**
 * 停靠切换 —— 「放右栏 / 放底部」两个按钮并排，当前所在的那个高亮。
 *
 * 两个按钮而不是一个来回切的图标：用户不必先从图标朝向推断"我现在在哪、按下去会
 * 去哪"，一眼就能看出当前位置和另一个可选位置。代价是多占 24px 横向空间，页签行
 * 右端放得下。
 */

import { PanelBottom, PanelRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import type { TerminalDock } from '../../../shared/terminal-bridge';

const BUTTON_CLASS =
  'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors';

export function TerminalDockToggle({
  dock,
  onChange,
}: {
  dock: TerminalDock;
  onChange: (next: TerminalDock) => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      <DockButton
        active={dock === 'sidebar'}
        label={t('rightSidebar.terminal.moveToSidebar')}
        onClick={() => onChange('sidebar')}
      >
        <PanelRight size={13} />
      </DockButton>
      <DockButton
        active={dock === 'bottom'}
        label={t('rightSidebar.terminal.moveToBottom')}
        onClick={() => onChange('bottom')}
      >
        <PanelBottom size={13} />
      </DockButton>
    </>
  );
}

function DockButton({
  active,
  label,
  onClick,
  children,
}: {
  active: boolean;
  label: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={active}
      title={label}
      onClick={onClick}
      className={cn(
        BUTTON_CLASS,
        // 当前所在位置用与"激活页签"同一档底色 `--surface` —— 两个控件在同一行里
        // 表示同一件事（"这个是我现在所在的"），底色不该是两种。主题里没有专门的
        // "选中按钮" token，复用激活页签那档才不会在换主题时掉色。
        active
          ? 'bg-[var(--surface)] text-[var(--text-primary)]'
          : 'text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
      )}
    >
      {children}
    </button>
  );
}

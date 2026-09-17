/**
 * TerminalDockHost —— 按停靠偏好把工作区终端面板挂到右栏或底部横条。
 *
 * 只有**一个**实例在挂：右栏里那个终端页签自己会渲染面板（sidebar 停靠），这个组件
 * 负责 bottom 停靠时的底部横条。`useTerminalDock` 是全局一份，所以两处不会同时渲染
 * 同一个面板 —— 同一个 xterm 实例只能有一个 DOM 宿主（xtermPool 一个 entry 一个 root
 * element），重复挂载会让输出写进不可见的那一份。
 *
 * 底部横条跟右栏一样是「面板」：收起只是不渲染，PTY 与 xterm 实例都活着（xtermPool
 * 只存实例不存 DOM）。宽度/高度不持久化，收起后回来用默认高度 —— 这属于视图态，
 * 不做跨重启记忆。
 */

import { useState } from 'react';

import { cn } from '@/lib/utils';
import { WorkspaceTerminalPanel } from './WorkspaceTerminalPanel';
import { useTerminalDock } from './useTerminalDock';

const DEFAULT_HEIGHT_PX = 280;
const MIN_HEIGHT_PX = 120;

interface Props {
  workdir: string;
  remoteHostId: string | null;
  /**
   * 底部横条是否展开。由调用方（MainLayout）持有，因为「有没有终端」和「用户要不
   * 要看」是两件事：收起后终端还在跑，再展开就回来了。
   */
  open: boolean;
  onRequestClose: () => void;
}

export function TerminalDockHost({ workdir, remoteHostId, open, onRequestClose }: Props) {
  const { dock, setDock } = useTerminalDock();
  const [height, setHeight] = useState(DEFAULT_HEIGHT_PX);

  if (dock !== 'bottom' || !open) return null;

  return (
    <div
      // 高度用它自己那条约 1px 的顶边拖动：拖拽目标太细会让用户骂人，所以留 4px
      // 命中区（视觉仍是 1px 边框）。
      className="relative flex shrink-0 flex-col border-t border-[var(--border-default)] bg-[var(--panel-bg)]"
      style={{ height: Math.max(MIN_HEIGHT_PX, height) }}
      data-testid="terminal-dock-bottom"
    >
      <div
        role="separator"
        aria-orientation="horizontal"
        className="absolute -top-1 left-0 right-0 h-2 cursor-row-resize"
        onPointerDown={(event) => {
          const startY = event.clientY;
          const startHeight = height;
          const onMove = (move: PointerEvent) => {
            setHeight(startHeight - (move.clientY - startY));
          };
          const onUp = () => {
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
          };
          window.addEventListener('pointermove', onMove);
          window.addEventListener('pointerup', onUp);
        }}
      />
      <WorkspaceTerminalPanel
        workdir={workdir}
        remoteHostId={remoteHostId}
        dock="bottom"
        onToggleDock={(next) => setDock(next)}
        onRequestClose={onRequestClose}
        className={cn('min-h-0 flex-1')}
      />
    </div>
  );
}

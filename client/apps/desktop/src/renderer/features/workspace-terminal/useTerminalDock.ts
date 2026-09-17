/**
 * 工作区终端的「停靠」偏好 —— 面板挂哪、要不要展开。
 *
 * 两个值都是**全局一份**（模块级），因为读它的组件分散在不同子树：右栏那个终端页签、
 * 底部横条、MainLayout 的快捷键。各自 useState 会互相看不到对方刚做的切换（典型现象：
 * 在右栏点「移到底部」，底部横条不出现）。
 *
 * 「挂哪」持久化在 main（`terminal-prefs.json`），内嵌 / 独立子窗口两个 renderer 看到
 * 同一份；「要不要展开」是纯视图态，不持久化 —— 重启后默认收起，需要时按快捷键或点
 * 入口展开。切换只改偏好，**不碰 PTY**：终端归工作区，换宿主只是把它挂到另一棵树，
 * xterm 实例与远端 shell 都活着（见 TerminalDockHost）。
 */

import { useEffect, useState } from 'react';

import { createLogger } from '@/lib/logger';
import type { TerminalDock } from '../../../shared/terminal-bridge';

const log = createLogger('workspaceTerminal.dock');

const DEFAULT_DOCK: TerminalDock = 'sidebar';

interface DockState {
  dock: TerminalDock;
  /** 底部横条是否展开。仅 dock === 'bottom' 时有意义。 */
  open: boolean;
}

let state: DockState = { dock: DEFAULT_DOCK, open: false };
let hydration: Promise<void> | null = null;
const listeners = new Set<(next: DockState) => void>();

function emit(next: Partial<DockState>): void {
  const merged = { ...state, ...next };
  if (merged.dock === state.dock && merged.open === state.open) return;
  state = merged;
  for (const listener of listeners) listener(state);
}

function hydrateOnce(): Promise<void> {
  if (hydration) return hydration;
  hydration = (async () => {
    try {
      const raw = await window.electronAPI?.terminal?.getDock?.();
      if (raw === 'sidebar' || raw === 'bottom') emit({ dock: raw });
    } catch (err) {
      // 读不到就用缺省值（右栏），功能不受影响。置回 null 让下次挂载再试一次。
      log.warn('read terminal dock failed', { err });
      hydration = null;
    }
  })();
  return hydration;
}

export interface TerminalDockControls extends DockState {
  setDock: (next: TerminalDock) => void;
  setOpen: (open: boolean) => void;
  toggle: () => void;
}

export function useTerminalDock(): TerminalDockControls {
  const [local, setLocal] = useState<DockState>(state);

  useEffect(() => {
    const listener = (next: DockState) => setLocal(next);
    listeners.add(listener);
    // 订阅后对齐一次：挂载期间别的组件可能已经改过值。
    setLocal(state);
    void hydrateOnce();
    return () => {
      listeners.delete(listener);
    };
  }, []);

  return {
    ...local,
    setDock: (next) => {
      // 切到右栏时顺带收起底部横条，免得留一个空壳；切到底部时直接展开，
      // 否则用户点了「移到底部」却什么都没发生（还得再按一次快捷键）。
      emit({ dock: next, open: next === 'bottom' ? true : false });
      void window.electronAPI?.terminal?.setDock?.(next)?.catch((err: unknown) => {
        log.warn('persist terminal dock failed', { next, err });
      });
    },
    setOpen: (open) => emit({ open }),
    toggle: () => emit({ open: !state.open }),
  };
}

/** 测试用：复位模块级状态。 */
export function __resetTerminalDockForTesting(): void {
  state = { dock: DEFAULT_DOCK, open: false };
  hydration = null;
  listeners.clear();
}

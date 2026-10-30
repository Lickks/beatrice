/**
 * 右下角浮动对话（照 Multica chat-store 的 floatingChatEnabled / isOpen 和 floating-chat-visibility）的状态：
 * - `enabled`：「显示右下角对话按钮」偏好（设置 → 个人 → 偏好设置），默认开，只存本机、所有团队空间共用
 * - `open`：面板开着没有，只在内存里；换页不关，重开桌面回到收起
 * - `askDockOpen`：任务详情的「问员工」分栏 / 抽屉开着。两个面板会叠在右下，所以它开着时浮钮和面板都不出，它一开浮动面板就收起
 * - 上次在浮动面板里用的那段对话，按团队空间各存一份（`lastFloatingChat`），没有就是新对话
 */
import { useSyncExternalStore } from 'react';

const ENABLED_KEY = 'beatrice.team.floatingChat.enabled';
const LAST_CHAT_KEY = (spaceId: string) => `beatrice.team.floatingChat.last:${spaceId}`;

interface FloatingChatState {
  enabled: boolean;
  open: boolean;
  askDockOpen: boolean;
}

function readEnabled(): boolean {
  try {
    return localStorage.getItem(ENABLED_KEY) !== '0';
  } catch {
    return true;
  }
}

let state: FloatingChatState | null = null;
const listeners = new Set<() => void>();
const current = () => (state ??= { enabled: readEnabled(), open: false, askDockOpen: false });
function patch(next: Partial<FloatingChatState>) {
  state = { ...current(), ...next };
  listeners.forEach((l) => l());
}

export function setFloatingChatEnabled(enabled: boolean) {
  try {
    localStorage.setItem(ENABLED_KEY, enabled ? '1' : '0');
  } catch {
    /* 存不了就只在本次生效 */
  }
  patch({ enabled, open: enabled && current().open });
}
export const setFloatingChatOpen = (open: boolean) => patch({ open });
export const toggleFloatingChat = () => patch({ open: !current().open });
export const setAskDockOpen = (askDockOpen: boolean) => patch(askDockOpen ? { askDockOpen, open: false } : { askDockOpen });

export function useFloatingChatState(): FloatingChatState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    current,
  );
}

/** 「对话」页已经整页显示同一段对话，浮动的那份就是重复（照 Multica isFloatingChatRouteSuppressed） */
export function isFloatingChatRouteSuppressed(pathname: string, chatPath: string): boolean {
  return pathname === chatPath || pathname.startsWith(`${chatPath}/`);
}

/** 浮钮和面板出不出：开关开着、不在「对话」页、任务详情的「问员工」没开 */
/** 快捷键开关浮动面板的闸：开关开着、不在「对话」页（照 Multica canToggleFloatingChat） */
export function canToggleFloatingChat(pathname: string, chatPath: string): boolean {
  return current().enabled && !isFloatingChatRouteSuppressed(pathname, chatPath);
}

/** 任务详情的「问员工」开着没有（开着时 Ctrl/⌘J 关它，不开浮动面板） */
export const isAskDockOpen = () => current().askDockOpen;

export function useFloatingChatVisible(pathname: string, chatPath: string): boolean {
  const { enabled, askDockOpen } = useFloatingChatState();
  return enabled && !askDockOpen && !isFloatingChatRouteSuppressed(pathname, chatPath);
}

export function lastFloatingChat(spaceId: string): string | null {
  try {
    return localStorage.getItem(LAST_CHAT_KEY(spaceId));
  } catch {
    return null;
  }
}

export function rememberFloatingChat(spaceId: string, chatId: string | null) {
  try {
    if (chatId) localStorage.setItem(LAST_CHAT_KEY(spaceId), chatId);
    else localStorage.removeItem(LAST_CHAT_KEY(spaceId));
  } catch {
    /* 存不了就下次重新开始 */
  }
}

/** 测试用：丢掉内存状态，下次从 localStorage 重读。 */
export function resetFloatingChatForTest() {
  state = null;
}

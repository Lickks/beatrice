/**
 * 桌面当前模式：`solo` 或 `team:<spaceId>`，按账号（dataOwnerId）分 key 存 localStorage。
 * 同步写入：发版重启走 app.exit()，异步写会丢。打开桌面时 `/` 按它跳回上次所在模式。
 */
import { teamPath } from './nav';

export type AppMode = 'solo' | `team:${string}`;

const BASE_KEY = 'team.mode.v1';

function storageKey(ownerId: string): string {
  return `${BASE_KEY}.owner.${encodeURIComponent(ownerId)}`;
}

export function teamMode(spaceId: string): AppMode {
  return `team:${spaceId}`;
}

export function modeSpaceId(mode: AppMode): string | null {
  return mode.startsWith('team:') && mode.length > 5 ? mode.slice(5) : null;
}

export function loadMode(ownerId: string | null): AppMode {
  if (!ownerId) return 'solo';
  try {
    const raw = localStorage.getItem(storageKey(ownerId));
    if (raw && raw.startsWith('team:') && raw.length > 5) return raw as AppMode;
  } catch {
    // localStorage 不可用时回 Solo
  }
  return 'solo';
}

export function saveMode(ownerId: string | null, mode: AppMode): void {
  if (!ownerId) return;
  try {
    localStorage.setItem(storageKey(ownerId), mode);
  } catch {
    // 写不进去只影响下次启动回到哪
  }
}

/** 模式的首页：Solo 回会话区，Team 回该空间的收件箱。 */
export function modeHomePath(mode: AppMode): string {
  const spaceId = modeSpaceId(mode);
  return spaceId ? teamPath(spaceId) : '/cc-agent';
}

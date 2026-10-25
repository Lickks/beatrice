/**
 * 设置页切页签前先问当前分区「能不能走」：分区用 `useSettingsLeaveGuard(ask)` 登记，
 * SettingsPage 切页签前 `await canLeave()`，返回 false 就留在原页签（如「通用」有没保存的修改、用户选了继续编辑）。
 */
import { createContext, useContext, useEffect, type MutableRefObject } from 'react';

export type LeaveGuard = () => Promise<boolean>;

export const SettingsLeaveGuardContext = createContext<MutableRefObject<LeaveGuard | null> | null>(null);

export function useSettingsLeaveGuard(ask: LeaveGuard): void {
  const holder = useContext(SettingsLeaveGuardContext);
  useEffect(() => {
    if (!holder) return;
    holder.current = ask;
    return () => {
      if (holder.current === ask) holder.current = null;
    };
  }, [holder, ask]);
}

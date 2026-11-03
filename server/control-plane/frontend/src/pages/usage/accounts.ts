// 账号显示口径（spec-B 0.3）。用量 / 合规 / 日志共用；账号列表读不到时退回原始登录名或 id。
import { useMemo } from "react";
import { listOperators, type ControlPlaneOperator } from "../../api";
import { useRead } from "./useRead";

export type TeamGroup = { key: string; name: string; spaceId?: string };

export type AccountIndex = {
  /** 账号列表读取失败（且没有旧数据）时为 true */
  failed: boolean;
  /** 按 id 或登录名查账号，依次尝试各个 key */
  find: (...keys: (string | null | undefined)[]) => ControlPlaneOperator | undefined;
  /** 显示文本：真人显示登录名；数字员工显示「员工名 · 空间名」 */
  text: (op: ControlPlaneOperator | undefined, fallback: string) => string;
  search: (op: ControlPlaneOperator) => string;
};

/** 账号显示文本。 */
export function accountText(op: ControlPlaneOperator | undefined, fallback: string): string {
  if (!op) return fallback;
  if (op.kind !== "ai") return op.username;
  const name = op.employee?.name || op.display_name || op.username;
  return `${name} · ${op.employee ? op.employee.space_name : "团队空间已删除"}`;
}

/** 搜索用文本：登录名、显示名、Unix 用户名、员工名、空间名、所有者名。 */
export function accountSearch(op: ControlPlaneOperator): string {
  return [op.username, op.display_name, op.unix_user, op.employee?.name, op.employee?.space_name, op.employee?.owner_name]
    .filter(Boolean)
    .join(" ");
}

/** 团队空间分组：真人合为一条；数字员工按所在空间；档案已删除归入「团队空间已删除」；查不到归入「未识别账号」。 */
export function teamOf(op: ControlPlaneOperator | undefined): TeamGroup {
  if (!op) return { key: "unknown", name: "未识别账号" };
  if (op.kind !== "ai") return { key: "human", name: "真人账号" };
  if (!op.employee) return { key: "deleted", name: "团队空间已删除" };
  return { key: `space:${op.employee.space_id}`, name: op.employee.space_name, spaceId: op.employee.space_id };
}

export function useAccounts(token: string): AccountIndex {
  const r = useRead(() => listOperators(token), [token]);
  const list = r.data;
  const failed = !!r.error && list === undefined;
  return useMemo(() => {
    const byKey = new Map<string, ControlPlaneOperator>();
    for (const o of list ?? []) {
      byKey.set(o.id, o);
      byKey.set(o.username, o);
    }
    const find = (...keys: (string | null | undefined)[]) => {
      for (const k of keys) {
        if (k) {
          const o = byKey.get(k);
          if (o) return o;
        }
      }
      return undefined;
    };
    return { failed, find, text: accountText, search: accountSearch };
  }, [list, failed]);
}

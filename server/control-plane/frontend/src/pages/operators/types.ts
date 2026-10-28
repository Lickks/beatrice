import type { AdminData, ControlPlaneNode, ModelGroup, OperatorMigration } from "../../api";
import type { OperatorRow } from "../operatorShared";

export type Tab = "overview" | "sessions" | "usage" | "workspace" | "migration" | "danger";
export const TABS: Array<{ id: Tab; label: string }> = [
  { id: "overview", label: "概况" },
  { id: "sessions", label: "会话" },
  { id: "usage", label: "用量" },
  { id: "workspace", label: "工作区" },
  { id: "migration", label: "迁移" },
  { id: "danger", label: "危险操作" },
];

/** 旧链接用过 ?tab=node（节点与迁移），并入迁移页签。 */
export function parseTab(raw: string | null): Tab {
  if (raw === "node") return "migration";
  return TABS.some((item) => item.id === raw) ? (raw as Tab) : "overview";
}

export type ConfirmKind = "reset" | "suspend" | "archive" | "delete" | "stop";
export type QuotaKind = "token" | "workspace";

/** 详情容器传给各页签的上下文。 */
export type DetailCtx = {
  token: string;
  operator: OperatorRow;
  nodes: ControlPlaneNode[];
  groups: ModelGroup[];
  /** 归属节点上的账号详情（额度、工作区、隔离、doctor），节点不可用时为空对象 */
  detail: AdminData;
  nodeError: string;
  busy: boolean;
  /** 刷新计数：页签里自己拉数据的部分依赖它重拉 */
  rev: number;
  migration: OperatorMigration | null;
  setMigration: (m: OperatorMigration | null) => void;
  refreshMigration: () => Promise<void>;
  /** 跑一个操作：忙碌态、成功 toast（可带撤销）、失败进错误条；rethrow 时失败改为抛出（InlineSelect 会 toast）。 */
  run: (
    fn: () => Promise<unknown>,
    ok: string,
    opts?: { reload?: "control" | "node" | "both" | "none"; undo?: () => void; rethrow?: boolean },
  ) => Promise<boolean>;
  setError: (message: string) => void;
  reloadAll: () => Promise<void>;
  confirm: (kind: ConfirmKind) => void;
  editQuota: (kind: QuotaKind) => void;
  newWorkspace: () => void;
  goTab: (tab: Tab) => void;
  requestNodeChange: (nodeId: string) => void;
};

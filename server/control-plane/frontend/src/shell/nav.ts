// 导航分组（顺序固定，spec-A 1.3）。详情页高亮父页，见 Sidebar。
import type { IconName } from "./icons";

export type NavItem = { to: string; label: string; icon: IconName; badge?: "nodes" | "compliance" };
export type NavGroup = { title?: string; items: NavItem[] };

export const NAV_GROUPS: NavGroup[] = [
  { items: [{ to: "/overview", label: "概览", icon: "overview" }] },
  {
    title: "人员与算力",
    items: [
      { to: "/operators", label: "账号", icon: "operators" },
      { to: "/teams", label: "团队空间", icon: "teams" },
      { to: "/nodes", label: "节点", icon: "nodes", badge: "nodes" },
      { to: "/upgrades", label: "引擎与升级", icon: "upgrades" },
    ],
  },
  {
    title: "模型",
    items: [
      { to: "/models", label: "模型目录", icon: "models" },
      { to: "/model-groups", label: "模型分组", icon: "model-groups" },
      { to: "/quotas", label: "额度", icon: "quotas" },
    ],
  },
  {
    title: "观测",
    items: [
      { to: "/usage", label: "用量", icon: "usage" },
      { to: "/compliance", label: "合规审查", icon: "compliance", badge: "compliance" },
      { to: "/logs", label: "日志", icon: "logs" },
    ],
  },
  {
    title: "发布与系统",
    items: [
      { to: "/client-releases", label: "客户端发版", icon: "releases" },
      { to: "/settings", label: "平台设置", icon: "settings" },
    ],
  },
];

/** 命令面板的「页面」候选 */
export const PAGE_ITEMS: NavItem[] = NAV_GROUPS.flatMap((g) => g.items);

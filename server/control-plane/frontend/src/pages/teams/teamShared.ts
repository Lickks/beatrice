// 团队空间页共用：Access 文案、风险判断、路径。
import type { TeamSpaceSummary } from "../../api";

export const ACCESS_LABEL: Record<string, string> = { private: "仅自己", members: "指定成员", space: "整个团队空间" };
export const ROLE_LABEL: Record<string, string> = { owner: "owner", admin: "管理员", member: "成员" };

export const spacePath = (id: string) => `/teams/${encodeURIComponent(id)}`;

export const hasRisk = (s: TeamSpaceSummary) => s.no_active_owner || s.stuck_employee_count > 0;

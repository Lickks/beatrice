// 错误码 → 中文（spec-A 0.2）。rpc 抛出的错误文本形如「原因 (错误码)」。
const CODE_TEXT: Record<string, string> = {
  operator_is_ai: "数字员工不能登录，没有密码和自建工作区",
  team_employee_orphan: "它所在的团队空间已删除，只能删除清理",
  team_employee_busy: "它还有运行在排队或进行中，先在团队里停掉再迁移",
  team_sole_owner: "他是某个团队空间唯一的 owner，先在「团队空间」页指定新 owner",
  team_owns_employees: "他名下还有数字员工，先在「团队空间」页转交",
  team_last_owner: "团队空间至少要保留一个启用中的 owner",
  team_employee_owner_invalid: "新所有者必须是这个空间里启用中的真人成员",
  team_employee_leads_squad: "它是某个小队的队长，先在团队里换队长或删小队",
  team_employee_node_cleanup_failed: "节点清理失败，员工已归档，节点恢复后再删一次",
};

/** 把任意错误转成界面文案；无对应码时原样显示。 */
export function friendlyError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  const m = /\(([A-Za-z0-9_]+)\)\s*$/.exec(msg);
  if (m && CODE_TEXT[m[1]]) return CODE_TEXT[m[1]];
  return msg || "未知错误";
}

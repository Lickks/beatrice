// 详情头下面一排点一下就能改的属性格：状态、归属节点、模型分组、两种额度、最近登录。
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { setOperatorModelGroup, setOperatorNodeTokenQuota, setOperatorNodeWorkspaceQuota, type ModelGroup } from "../../api";
import { nodeStatus } from "../../components/NodeSelect";
import { InlineSelect, RelTime, StatusDot } from "../../components/ui";
import { LIFECYCLE_DONE, isAi, lifecycleLabel, lifecycleOf, lifecycleTone, setOperatorLifecycle, type LifecycleTarget } from "../operatorShared";
import { bytes, dotTone, pick, quotaInfo, quotaRaw, tokens } from "./data";
import type { DetailCtx, QuotaKind } from "./types";

function Cell({ label, extra, children }: { label: string; extra?: ReactNode; children: ReactNode }) {
  return (
    <div className="acc-cell">
      <div className="acc-cell-l">{label}{extra}</div>
      <div className="acc-cell-v">{children}</div>
    </div>
  );
}

const groupCount = (group: ModelGroup, engine: "claude" | "codex") => (group.model_ids?.[engine] || []).length;
export const groupEmpty = (group: ModelGroup) => !groupCount(group, "claude") && !groupCount(group, "codex");
export { groupCount };

export const saveQuota = (ctx: DetailCtx, kind: QuotaKind, raw: number | null) =>
  kind === "token"
    ? setOperatorNodeTokenQuota(ctx.token, ctx.operator.id, raw)
    : setOperatorNodeWorkspaceQuota(ctx.token, ctx.operator.id, raw);

/** 额度的就地编辑：跟随默认 / 不限直接保存，自定义弹框填数。头部和工作区页签共用。 */
export function QuotaCell({ ctx, kind }: { ctx: DetailCtx; kind: QuotaKind }) {
  const q = quotaInfo(ctx.detail);
  const token = kind === "token";
  const mode = token ? q.tokenMode : q.wsMode;
  const limit = token ? q.tokenLimit : q.wsLimit;
  const custom = token ? q.tokenCustomM : q.wsCustomMb;
  const fmt = (n: number) => (token ? tokens(n) : bytes(n));
  const display =
    ctx.nodeError ? "不可用"
    : mode === "unlimited" ? "不限"
    : mode === "custom" ? `自定义 ${fmt(token ? (custom || 0) * 1e6 : (custom || 0) * 1048576)}`
    : `跟随默认${limit ? ` · ${fmt(limit)}` : ""}`;
  const toRaw = (m: string): number | null => (m === "unlimited" ? 0 : null);
  const prevRaw = quotaRaw(kind, q);
  const save = (raw: number | null) => saveQuota(ctx, kind, raw);
  const name = token ? "token 额度" : "工作区配额";

  return (
    <InlineSelect
      value={mode}
      display={display}
      disabled={!!ctx.nodeError}
      options={[
        { value: "global", label: "跟随默认" },
        { value: "unlimited", label: "不限" },
        mode === "custom" ? { value: "edit", label: "修改自定义值…" } : { value: "custom", label: "自定义…" },
      ]}
      onChange={(next) => {
        if (next === "custom" || next === "edit") {
          ctx.editQuota(kind);
          return;
        }
        return ctx.run(() => save(toRaw(next)), `${name}已保存`, {
          rethrow: true,
          undo: () => void ctx.run(() => save(prevRaw), `${name}已恢复`),
        });
      }}
    />
  );
}

export default function Attrs({ ctx }: { ctx: DetailCtx }) {
  const { operator, nodes, groups, token } = ctx;
  const life = lifecycleOf(operator);
  const home = nodes.find((node) => node.id === operator.home_node_id);
  const homeState = home ? nodeStatus(home) : null;
  const groupId = operator.model_group_id || "";
  const group = groups.find((item) => item.id === groupId);
  const lastLogin = operator.last_login_at ?? pick(operator as Record<string, any>, "login.last_login_at");

  const setLife = (target: LifecycleTarget) =>
    ctx.run(() => setOperatorLifecycle(token, operator.id, target), LIFECYCLE_DONE[target], {
      reload: "control",
      rethrow: true,
      undo: () => void ctx.run(() => setOperatorLifecycle(token, operator.id, life as LifecycleTarget), LIFECYCLE_DONE[life as LifecycleTarget], { reload: "control" }),
    });

  return (
    <div className="acc-attrs">
      <Cell label="状态">
        <InlineSelect
          value={life}
          display={<StatusDot tone={lifecycleTone(life)}>{lifecycleLabel(life)}</StatusDot>}
          options={[
            { value: "active", label: "启用" },
            { value: "suspended", label: "已停用", hint: "禁止登录" },
            { value: "archived", label: "已归档", hint: "保留数据" },
          ]}
          onChange={(next) => {
            if (next === "suspended") ctx.confirm("suspend");
            else if (next === "archived") ctx.confirm("archive");
            else return setLife("active");
          }}
        />
      </Cell>

      <Cell label="归属节点" extra={home && <Link className="acc-cell-link" to={`/nodes/${encodeURIComponent(home.id)}`}>节点详情</Link>}>
        <InlineSelect
          value={operator.home_node_id || ""}
          display={
            operator.home_node_id
              ? <StatusDot tone={dotTone(homeState?.tone || "neutral")}>{operator.home_node_name || home?.name || operator.home_node_id}</StatusDot>
              : <StatusDot tone="bad">未分配</StatusDot>
          }
          options={nodes.map((node) => ({ value: node.id, label: node.name, hint: nodeStatus(node).label }))}
          footer={operator.home_node_id ? "换节点属于迁移：会先预检，再确认" : "分配后用户即可在该节点上使用"}
          onChange={(next) => ctx.requestNodeChange(next)}
        />
      </Cell>

      <Cell label="模型分组">
        <InlineSelect
          value={groupId}
          display={<>{operator.model_group_name || group?.name || "未挂组"}{group && groupEmpty(group) && <span title="该分组两个引擎都是空清单，此账号没有模型可用"> ⚠</span>}</>}
          options={[
            { value: "", label: "不挂分组", hint: "按平台默认" },
            ...groups.map((item) => ({
              value: item.id,
              label: item.name,
              hint: groupEmpty(item) ? "空清单" : `claude ${groupCount(item, "claude")} / codex ${groupCount(item, "codex")}`,
            })),
          ]}
          onChange={(next) =>
            ctx.run(() => setOperatorModelGroup(token, operator.id, next || null), next ? "模型分组已更新" : "已摘掉模型分组，该账号按平台默认分组算", {
              reload: "control",
              rethrow: true,
              undo: () => void ctx.run(() => setOperatorModelGroup(token, operator.id, groupId || null), "模型分组已恢复", { reload: "control" }),
            })
          }
        />
      </Cell>

      <Cell label="5 小时 token 额度"><QuotaCell ctx={ctx} kind="token" /></Cell>
      <Cell label="工作区配额"><QuotaCell ctx={ctx} kind="workspace" /></Cell>
      <Cell label="最近登录">
        {isAi(operator) ? <span className="faint">数字员工不登录</span> : <RelTime value={lastLogin} empty="从未登录" />}
      </Cell>
    </div>
  );
}

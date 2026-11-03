// 账号详情的各类对话框与账号级操作（spec-A 4.4 / 4.6 / 4.7）。
// 高影响操作进右侧影响单（ImpactSheet），单步填写用居中 Modal。
import { useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import {
  assignOperatorNode,
  cleanupOperatorNodeData,
  createOperatorNodeWorkspace,
  deleteOperator,
  resetOperatorPassword,
  rpc,
  setOperatorModelGroup,
  setOperatorNodeTokenQuota,
  setOperatorNodeWorkspaceQuota,
  stopOperatorNodeRuntime,
  type AdminData,
  type ControlPlaneNode,
  type ModelGroup,
} from "../../api";
import { friendlyError } from "../../errors";
import { ImpactSheet, Modal, useToast } from "../../ui";
import { MigrationSheet, nodeHint } from "./Migration";
import {
  displayName,
  humanImpact,
  isAi,
  kindText,
  lifeOf,
  nodeNameOf,
  type Dialog,
  type Operator,
} from "./model";
import { nodeInfo, type QuotaView } from "./nodeData";

export type Notify = ReturnType<typeof useToast>;

/** 详情页给分区与对话框共用的上下文。 */
export type Ctx = {
  token: string;
  op: Operator;
  nodes: ControlPlaneNode[];
  groups: ModelGroup[];
  /** 节点详情里的 5 小时额度（三态设定 + 用量） */
  quota: QuotaView | null;
  /** 归属节点详情原始数据（工作区、会话、Doctor 等分区用） */
  detail: AdminData | undefined;
  /** 归属节点是否可读（未分配或节点数据读取失败时为 false） */
  nodeOk: boolean;
  home: ControlPlaneNode | undefined;
  info: ReturnType<typeof nodeInfo>;
  migRunning: boolean;
  /** 账号、节点、额度、节点详情全部重读 */
  reloadAll: () => void;
  /** 分区里的数据随它一起重读（工作区、会话、用量） */
  rev: number;
  setTab: (t: "overview" | "sessions" | "usage" | "workspace") => void;
  open: (d: Dialog) => void;
  setSecret: (s: { title: string; secret: string; hint: string }) => void;
  notify: Notify;
};

// ---------- 可复用操作 ----------

/** 账号生命周期（契约）：停用 / 恢复 / 归档。数字员工也用这三个，服务端按 kind 转到团队侧。 */
export function lifeCall(token: string, userId: string, action: "suspend" | "resume" | "archive") {
  const method = {
    suspend: "admin_operator_suspend",
    resume: "admin_operator_resume",
    archive: "admin_operator_archive",
  }[action];
  return rpc<AdminData>(token, method, { user_id: userId });
}

/** 恢复启用（真人「恢复启用」、数字员工「恢复员工」）。撤销回到原来的生命周期。 */
export async function resumeAccount(ctx: Ctx) {
  const prev = lifeOf(ctx.op);
  const label = isAi(ctx.op) ? "员工已恢复" : "账号已恢复启用";
  try {
    await lifeCall(ctx.token, ctx.op.id, "resume");
    ctx.reloadAll();
    ctx.notify({
      text: label,
      undo: {
        run: async () => {
          try {
            if (prev === "archived") await lifeCall(ctx.token, ctx.op.id, "archive");
            else if (prev === "suspended") await lifeCall(ctx.token, ctx.op.id, "suspend");
            ctx.reloadAll();
          } catch (e) {
            ctx.notify({ tone: "error", text: friendlyError(e) });
          }
        },
      },
    });
  } catch (e) {
    ctx.notify({ tone: "error", text: friendlyError(e) });
  }
}

async function putToken(ctx: Ctx, value: number | null) {
  await setOperatorNodeTokenQuota(ctx.token, ctx.op.id, value);
  ctx.reloadAll();
}

/** 5 小时额度：跟随默认 = null，不限 = 0，自定义 = 值（token）。 */
export async function changeTokenQuota(ctx: Ctx, next: number | null, label = "5 小时额度") {
  const prev = ctx.quota?.setting ?? null;
  try {
    await putToken(ctx, next);
    ctx.notify({
      text: `${label}已保存`,
      undo: {
        run: () => putToken(ctx, prev).catch((e) => ctx.notify({ tone: "error", text: friendlyError(e) })),
      },
    });
  } catch (e) {
    ctx.notify({ tone: "error", text: friendlyError(e) });
  }
}

async function putWorkspace(ctx: Ctx, bytes: number | null) {
  await setOperatorNodeWorkspaceQuota(ctx.token, ctx.op.id, bytes);
  ctx.reloadAll();
}

/** 工作区配额：跟随默认 = null，不限 = 0，自定义 = 字节数。 */
export async function changeWorkspaceQuota(ctx: Ctx, next: number | null) {
  const prev = ctx.info.workspaceQuotaBytes;
  try {
    await putWorkspace(ctx, next);
    ctx.notify({
      text: "工作区配额已保存",
      undo: {
        run: () => putWorkspace(ctx, prev).catch((e) => ctx.notify({ tone: "error", text: friendlyError(e) })),
      },
    });
  } catch (e) {
    ctx.notify({ tone: "error", text: friendlyError(e) });
  }
}

/** 模型分组：null = 摘掉分组（落到默认分组）。 */
export async function changeGroup(ctx: Ctx, groupId: string | null) {
  const prev = ctx.op.model_group_id ?? null;
  try {
    await rpcSetGroup(ctx, groupId);
    ctx.reloadAll();
    ctx.notify({
      text: groupId ? "模型分组已更新" : "已摘掉模型分组，该账号按平台默认分组算",
      undo: {
        run: () =>
          rpcSetGroup(ctx, prev)
            .then(() => ctx.reloadAll())
            .catch((e) => ctx.notify({ tone: "error", text: friendlyError(e) })),
      },
    });
  } catch (e) {
    ctx.notify({ tone: "error", text: friendlyError(e) });
  }
}

function rpcSetGroup(ctx: Ctx, groupId: string | null) {
  return setOperatorModelGroup(ctx.token, ctx.op.id, groupId);
}

// ---------- 对话框 ----------

export function DetailDialogs({ ctx, dlg, close }: { ctx: Ctx; dlg: Dialog | null; close: () => void }) {
  if (!dlg) return null;
  const { op } = ctx;
  const name = op.username;
  const node = nodeNameOf(ctx.nodes, op.home_node_id, op.home_node_name);

  switch (dlg) {
    case "suspend":
      return <SuspendSheet ctx={ctx} close={close} />;
    case "archive":
      return <ArchiveSheet ctx={ctx} close={close} />;
    case "delete":
      return <DeleteSheet ctx={ctx} close={close} />;
    case "stop":
      return (
        <SimpleSheet
          ctx={ctx}
          close={close}
          title="仅停止运行时"
          who={`${name}（${kindText(op)}）`}
          what={`${node} 上的运行时进程`}
          undo="进程停掉后不能撤回，数据保留"
          body={
            isAi(op)
              ? "会同时取消它在团队里排队和进行中的运行，再停掉节点上的运行时进程，不删任何数据。"
              : `会停掉该账号在 ${node} 上的全部运行时进程，正在跑的任务会被中断，不删任何数据。`
          }
          label="确认停止"
          danger
          run={() => stopOperatorNodeRuntime(ctx.token, op.id)}
          okText="运行时已停止"
        />
      );
    case "cleanup":
      return <CleanupSheet ctx={ctx} close={close} />;
    case "migrate":
      return (
        <MigrationSheet
          token={ctx.token}
          user={op}
          nodes={ctx.nodes}
          running={ctx.migRunning}
          onClose={close}
          onStarted={ctx.reloadAll}
        />
      );
    case "assign":
      return <AssignModal ctx={ctx} close={close} />;
    case "assign-home":
      return <AssignHomeSheet ctx={ctx} close={close} />;
    case "reset":
      return <ResetSheet ctx={ctx} close={close} />;
    case "workspace":
      return <WorkspaceModal ctx={ctx} close={close} />;
    case "quota-token":
      return <CustomQuotaModal ctx={ctx} close={close} kind="token" />;
    case "quota-workspace":
      return <CustomQuotaModal ctx={ctx} close={close} kind="workspace" />;
  }
}

/** 通用的单次执行影响单：成功即关闭并提示，失败留在单内。 */
function SimpleSheet(p: {
  ctx: Ctx;
  close: () => void;
  title: string;
  who: ReactNode;
  what: ReactNode;
  undo: ReactNode;
  body: ReactNode;
  label: string;
  danger?: boolean;
  run: () => Promise<unknown>;
  okText: string;
  requireName?: string;
  /** 成功后的去处；给了就不再重读账号（账号已经不在了） */
  onDone?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const go = async () => {
    setBusy(true);
    setErr(null);
    try {
      await p.run();
      p.ctx.notify({ text: p.okText });
      if (p.onDone) p.onDone();
      else p.ctx.reloadAll();
      p.close();
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <ImpactSheet
      open
      title={p.title}
      onClose={p.close}
      busy={busy}
      who={p.who}
      what={p.what}
      undo={p.undo}
      now={busy ? "处理中" : "未开始"}
      confirmName={p.requireName}
      error={err}
      primary={{ label: p.label, onClick: () => void go(), danger: p.danger }}
    >
      <p>{p.body}</p>
    </ImpactSheet>
  );
}

function SuspendSheet({ ctx, close }: { ctx: Ctx; close: () => void }) {
  return (
    <SimpleSheet
      ctx={ctx}
      close={close}
      title="停用账号"
      who={`${displayName(ctx.op)}（${kindText(ctx.op)}）`}
      what="登录与节点票刷新"
      undo="可随时恢复启用"
      body={
        <>
          停用后禁止登录和节点票刷新，可随时恢复启用。
          {humanImpact(ctx.op).map((l) => (
            <span key={l} className="sheet-line">
              {l}
            </span>
          ))}
        </>
      }
      label="确认停用"
      danger
      run={() => lifeCall(ctx.token, ctx.op.id, "suspend")}
      okText="账号已停用"
    />
  );
}

function ArchiveSheet({ ctx, close }: { ctx: Ctx; close: () => void }) {
  const ai = isAi(ctx.op);
  return (
    <SimpleSheet
      ctx={ctx}
      close={close}
      title={ai ? "归档员工" : "归档账号"}
      who={`${displayName(ctx.op)}（${kindText(ctx.op)}）`}
      what={ai ? "团队里的排队与进行中运行，员工工位" : "登录；磁盘数据保留"}
      undo="可恢复启用，数据已保留"
      body={
        ai ? (
          "员工归档后，团队里排队和进行中的运行会被取消，谁也唤醒不了它；工位和数据保留，可随时恢复。"
        ) : (
          <>
            归档后禁止登录，磁盘数据保留。
            {humanImpact(ctx.op).map((l) => (
              <span key={l} className="sheet-line">
                {l}
              </span>
            ))}
          </>
        )
      }
      label={ai ? "确认归档员工" : "确认归档"}
      danger
      run={() => lifeCall(ctx.token, ctx.op.id, "archive")}
      okText={ai ? "员工已归档" : "账号已归档，磁盘数据已保留。"}
    />
  );
}

function DeleteSheet({ ctx, close }: { ctx: Ctx; close: () => void }) {
  const { op } = ctx;
  const navigate = useNavigate();
  const ai = isAi(op);
  const orphan = ai && !op.employee;
  const title = ai ? "删除员工" : "永久删除账号";
  const body = !ai
    ? "账号连同归属节点上的全部数据（工作区文件、会话记录、Linux 用户）一并永久删除，不可恢复。归属节点离线时删不掉，等节点恢复后再删。"
    : orphan
      ? "所在团队空间已删除，只清理节点上的 Linux 用户和工位，不可恢复。归属节点离线时删不掉，等节点恢复后再删。"
      : "会清掉它的工位和节点上的 Linux 用户；它作为负责人的未完成任务会清空负责人，它负责的自动化会暂停；历史记录里它的名字保留。不可恢复。归属节点离线时删不掉，等节点恢复后再删。";
  return (
    <SimpleSheet
      ctx={ctx}
      close={close}
      title={title}
      who={`${displayName(op)}（${kindText(op)}）`}
      what={ai ? "工位与节点上的 Linux 用户" : "账号数据、工作区文件、会话记录、Linux 用户"}
      undo="不能撤回"
      body={body}
      label={ai ? "删除员工" : "永久删除"}
      danger
      requireName={ai && op.employee ? op.employee.name : op.username}
      run={() => deleteOperator(ctx.token, op.id)}
      okText="已删除"
      onDone={() => navigate("/operators")}
    />
  );
}

const SCOPES: { key: string; label: string }[] = [
  { key: "sessions", label: "会话与 turn 记录" },
  { key: "workspaces", label: "工作区文件" },
  { key: "runtime", label: "运行时进程与状态" },
  { key: "isolation", label: "Linux 用户与隔离绑定" },
];

function CleanupSheet({ ctx, close }: { ctx: Ctx; close: () => void }) {
  const [scopes, setScopes] = useState<string[]>([]);
  const node = nodeNameOf(ctx.nodes, ctx.op.home_node_id, ctx.op.home_node_name);
  const toggle = (k: string) => setScopes((s) => (s.includes(k) ? s.filter((x) => x !== k) : [...s, k]));
  // 点击后立即关闭步骤，后台执行；失败走结果提示。
  const go = () => {
    const { token, op } = ctx;
    close();
    cleanupOperatorNodeData(token, op.id, scopes).then(
      () => {
        ctx.notify({ text: "节点数据已清理" });
        ctx.reloadAll();
      },
      (e) => ctx.notify({ tone: "error", text: friendlyError(e) })
    );
  };
  return (
    <ImpactSheet
      open
      title="永久清理节点数据"
      onClose={close}
      who={ctx.op.username}
      what={`${node} 上勾选的范围`}
      undo="不能撤回"
      now="未开始"
      confirmName={ctx.op.username}
      primary={{ label: "确认清理", onClick: go, danger: true, disabled: scopes.length === 0 }}
    >
      <p>清理 {node} 上勾选的范围，不可恢复，需输入账号名确认。</p>
      {SCOPES.map((s) => (
        <label key={s.key} className="check-line">
          <input type="checkbox" checked={scopes.includes(s.key)} onChange={() => toggle(s.key)} />
          {s.label}
        </label>
      ))}
    </ImpactSheet>
  );
}

function AssignModal({ ctx, close }: { ctx: Ctx; close: () => void }) {
  const [nodeId, setNodeId] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const node = ctx.nodes.find((n) => n.id === nodeId);
  const go = async () => {
    setBusy(true);
    setErr(null);
    try {
      await assignOperatorNode(ctx.token, ctx.op.id, nodeId);
      ctx.notify({ text: `已把 ${ctx.op.username} 分配到 ${node?.name ?? nodeId}` });
      ctx.reloadAll();
      close();
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open
      title={`分配 ${ctx.op.username} 到节点`}
      onClose={close}
      busy={busy}
      footer={
        <>
          <button type="button" className="btn" onClick={close} disabled={busy}>
            取消
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void go()} disabled={busy || !nodeId}>
            {busy ? "处理中…" : "分配"}
          </button>
        </>
      }
    >
      <p>只记录归属，不搬数据；用户之后在该节点上得到一个全新环境。</p>
      <NodeSelect nodes={ctx.nodes} value={nodeId} onChange={setNodeId} disabled={busy} />
      {nodeHint(node) && <p className="step-hint">{nodeHint(node)}</p>}
      {err && <p className="step-error">■ {err}</p>}
    </Modal>
  );
}

export function NodeSelect({
  nodes,
  value,
  onChange,
  disabled,
  exclude,
}: {
  nodes: ControlPlaneNode[];
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
  exclude?: string | null;
}) {
  const list = nodes.filter((n) => n.id !== exclude);
  return (
    <select className="input" aria-label="选择节点" value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
      <option value="">选择节点 ▾</option>
      {list.map((n) => (
        <option key={n.id} value={n.id}>
          {n.name} · {String(n.status)}
        </option>
      ))}
    </select>
  );
}

function AssignHomeSheet({ ctx, close }: { ctx: Ctx; close: () => void }) {
  const [nodeId, setNodeId] = useState("");
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const from = nodeNameOf(ctx.nodes, ctx.op.home_node_id, ctx.op.home_node_name);
  const target = ctx.nodes.find((n) => n.id === nodeId);
  const go = async () => {
    setBusy(true);
    setErr(null);
    try {
      await assignOperatorNode(ctx.token, ctx.op.id, nodeId);
      ctx.notify({ text: "归属节点已更新；原节点数据未迁移。" });
      ctx.reloadAll();
      close();
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <ImpactSheet
      open
      title={`仅改归属：${ctx.op.username}`}
      onClose={close}
      busy={busy}
      who={ctx.op.username}
      what={
        <>
          归属节点 {from} →{" "}
          <NodeSelect nodes={ctx.nodes} value={nodeId} onChange={setNodeId} disabled={busy} exclude={ctx.op.home_node_id} />
          {nodeHint(target) && <span className="step-hint">{nodeHint(target)}</span>}
        </>
      }
      undo="改回原节点即可，不搬数据"
      now={busy ? "处理中" : "未开始"}
      error={err}
      primary={{ label: "仅改归属，不搬数据", onClick: () => void go(), danger: true, disabled: !nodeId || !ack }}
    >
      <p>只改归属记录，不搬任何数据；用户在目标节点得到一个空环境，原节点上的数据原地保留。</p>
      <label className="check-line">
        <input type="checkbox" checked={ack} disabled={busy} onChange={(e) => setAck(e.target.checked)} />
        我知道不会搬数据，用户在目标节点得到的是空环境
      </label>
    </ImpactSheet>
  );
}

function ResetSheet({ ctx, close }: { ctx: Ctx; close: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const go = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await resetOperatorPassword(ctx.token, ctx.op.id);
      const secret = r.password ?? r.initial_password;
      if (!secret) {
        setErr("密码已重置，但服务端没有返回新密码，请再重置一次。");
        return;
      }
      ctx.notify({ text: "密码已重置" });
      ctx.setSecret({ title: `${ctx.op.username} 的新密码`, secret, hint: "新密码只显示这一次，关闭后不能再查看。" });
      close();
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <ImpactSheet
      open
      title={`重置 ${ctx.op.username} 的密码`}
      onClose={close}
      busy={busy}
      who={`${ctx.op.username}（真人）`}
      what="登录密码"
      undo="不能撤回"
      now={busy ? "处理中" : "未开始"}
      error={err}
      primary={{ label: "确认重置", onClick: () => void go(), danger: true }}
    >
      <p>新密码只显示一次，旧的登录凭证立即失效。</p>
    </ImpactSheet>
  );
}

function WorkspaceModal({ ctx, close }: { ctx: Ctx; close: () => void }) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const trimmed = name.trim();
  const go = async () => {
    setBusy(true);
    setErr(null);
    try {
      await createOperatorNodeWorkspace(ctx.token, ctx.op.id, trimmed);
      ctx.notify({ text: "工作区已创建" });
      ctx.reloadAll();
      close();
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open
      title={`为 ${ctx.op.username} 代建工作区`}
      onClose={close}
      busy={busy}
      footer={
        <>
          <button type="button" className="btn" onClick={close} disabled={busy}>
            取消
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void go()} disabled={busy || !trimmed}>
            {busy ? "处理中…" : "创建"}
          </button>
        </>
      }
    >
      <label className="field">
        <span>工作区名</span>
        <input className="input" value={name} disabled={busy} onChange={(e) => setName(e.target.value)} />
      </label>
      {err && <p className="step-error">■ {err}</p>}
    </Modal>
  );
}

function CustomQuotaModal({ ctx, close, kind }: { ctx: Ctx; close: () => void; kind: "token" | "workspace" }) {
  const isToken = kind === "token";
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const num = Number(value);
  const valid = value.trim() !== "" && Number.isFinite(num) && num > 0;
  const go = async () => {
    setBusy(true);
    setErr(null);
    try {
      if (isToken) await changeTokenQuota(ctx, Math.round(num * 1_000_000), "5 小时额度");
      else await changeWorkspaceQuota(ctx, Math.round(num * 1_048_576));
      close();
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open
      title={isToken ? "自定义 5 小时 Token 额度" : "自定义工作区配额"}
      onClose={close}
      busy={busy}
      footer={
        <>
          <button type="button" className="btn" onClick={close} disabled={busy}>
            取消
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void go()} disabled={busy || !valid}>
            {busy ? "保存中…" : "保存"}
          </button>
        </>
      }
    >
      <label className="field">
        <span>{isToken ? "每档上限（百万 Token）" : "配额（MB）"}</span>
        <input
          className="input"
          type="number"
          inputMode="decimal"
          min={isToken ? 0.1 : 1}
          step={isToken ? 0.1 : 1}
          value={value}
          disabled={busy}
          onChange={(e) => setValue(e.target.value)}
        />
      </label>
      {err && <p className="step-error">■ {err}</p>}
    </Modal>
  );
}

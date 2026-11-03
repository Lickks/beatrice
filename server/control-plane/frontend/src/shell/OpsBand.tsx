import { useNavigate } from "react-router-dom";
import { useAuth } from "../auth";
import {
  cancelOperatorMigration,
  getEngineUpdateStatus,
  getNodeUpgradeOverview,
  listRunningMigrations,
  type EngineUpdateState,
  type NodeUpgradeOverview,
  type OperatorMigration,
} from "../api";
import { friendlyError } from "../errors";
import { StatusMark, usePolling, useToast } from "../ui";

// 迁移阶段（spec-A 4.8）
const PHASE_LABEL: Record<string, string> = {
  preflight: "预检",
  provision: "目标节点准备账号",
  precopy: "预拷贝（用户照常可用）",
  freeze: "冻结账号（断开连接）",
  final: "补传冻结前的改动",
  commit: "落位到目标节点",
  verify: "校验",
  flip: "切换归属",
  evict: "驱逐源连接",
  done: "完成",
};
// 取消只在不可逆阶段之前可用
const CANCELLABLE_PHASES = new Set(["preflight", "provision", "precopy"]);

// 引擎更新的阶段（spec-A 8.3）
const ENGINE_NAME: Record<string, string> = { claude: "Claude Code", codex: "Codex" };
const ENGINE_STAGE: Record<string, string> = {
  pending: "等待节点领取",
  queued: "排队中",
  resolving: "查询版本信息",
  downloading: "下载中",
  extracting: "解压中",
  installing: "安装依赖中",
  verifying: "校验版本",
  takeover: "切换版本中",
};

type BandItem = {
  key: string;
  text: string;
  stage: string;
  /** 0–100；未知时 0 */
  percent: number;
  state: string;
  to: string;
  cancel?: () => void;
};

const LOCKED = "已锁定，不能取消";

function engineItems(s: EngineUpdateState | undefined): BandItem[] {
  const agg: Record<string, { total: number; busy: number; stage?: string }> = {};
  for (const perNode of Object.values(s?.nodes ?? {})) {
    for (const [engine, entry] of Object.entries(perNode)) {
      if (!ENGINE_NAME[engine]) continue;
      const a = (agg[engine] ??= { total: 0, busy: 0 });
      a.total += 1;
      if (entry?.stage && ENGINE_STAGE[entry.stage]) {
        a.busy += 1;
        a.stage ??= entry.stage;
      }
    }
  }
  return Object.entries(agg)
    .filter(([, a]) => a.busy > 0)
    .map(([engine, a]) => {
      const done = a.total - a.busy;
      return {
        key: `eng:${engine}`,
        text: `引擎更新 · ${ENGINE_NAME[engine]} · 已结束 ${done}/${a.total} 节点`,
        stage: ENGINE_STAGE[a.stage ?? ""] ?? "下载校验中",
        percent: a.total ? (done / a.total) * 100 : 0,
        state: LOCKED,
        to: "/upgrades",
      };
    });
}

function upgradeItems(o: NodeUpgradeOverview | undefined): BandItem[] {
  return (o?.jobs ?? [])
    .filter((j) => j.status === "queued" || j.status === "running")
    .map((j) => {
      const total = j.node_ids.length;
      const done = Object.keys(j.results ?? {}).length;
      return {
        key: `upg:${j.id}`,
        text: `节点升级 · 升到 ${j.version}`,
        stage: `${j.status === "running" ? "进行中" : "排队中"} · ${done}/${total} 台`,
        percent: total ? (done / total) * 100 : 0,
        state: LOCKED,
        to: "/upgrades",
      };
    });
}

/**
 * 全局「进行中」带：账号迁移、引擎更新、节点升级。无进行中时整块不渲染。
 * 迁移有进行中时 2 秒一次，引擎更新和节点升级 5 秒一次，没有就 60 秒探一次；页面不可见时暂停。
 */
export function OpsBand() {
  const { token } = useAuth();
  const navigate = useNavigate();
  const notify = useToast();
  const t = token ?? "";

  const migr = usePolling(
    () => listRunningMigrations(t).then((r) => r.migrations),
    (d) => (d && d.length ? 2_000 : 60_000),
    [t]
  );
  const eng = usePolling(
    () => getEngineUpdateStatus(t),
    (d) => (engineItems(d).length ? 5_000 : 60_000),
    [t]
  );
  const upg = usePolling(
    () => getNodeUpgradeOverview(t),
    (d) => (upgradeItems(d).length ? 5_000 : 60_000),
    [t]
  );

  const cancelMigration = async (m: OperatorMigration) => {
    try {
      await cancelOperatorMigration(t, m.id);
      notify({ tone: "ok", text: "已请求取消，目标节点上已传的部分会删掉" });
      migr.reload();
    } catch (e) {
      notify({ tone: "error", text: friendlyError(e) });
    }
  };

  const migrationItems: BandItem[] = (migr.data ?? []).map((m) => {
    const cancellable = !m.cancel_requested && CANCELLABLE_PHASES.has(m.phase);
    return {
      key: `mig:${m.id}`,
      text: `账号 ${m.username ?? m.user_id} · 迁移到 ${m.target_node_id}`,
      stage: PHASE_LABEL[m.phase] ?? m.phase,
      percent: m.bytes_total ? Math.min(100, ((m.bytes_done ?? 0) / m.bytes_total) * 100) : 0,
      state: m.cancel_requested ? "已请求取消" : cancellable ? "可取消" : LOCKED,
      to: `/operators/${m.user_id}`,
      cancel: cancellable ? () => void cancelMigration(m) : undefined,
    };
  });

  const items = [...migrationItems, ...engineItems(eng.data), ...upgradeItems(upg.data)];
  if (!token || items.length === 0) return null;

  return (
    <div className="band">
      <div className="band-label">进行中 {items.length}</div>
      <div className="band-rows">
        {items.map((it) => (
          <div className="band-row" key={it.key}>
            <button type="button" className="band-open" onClick={() => navigate(it.to)}>
              <span className="band-text">
                <StatusMark tone="busy">
                  {it.text} · {it.stage}
                </StatusMark>
              </span>
            </button>
            <div
              className="band-bar"
              role="progressbar"
              aria-label={it.text}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(it.percent)}
            >
              <div className="band-bar-fill" style={{ width: `${it.percent}%` }} />
            </div>
            <span className="band-state">{it.state}</span>
            {it.cancel ? (
              <button type="button" className="btn band-cancel" onClick={it.cancel}>
                取消
              </button>
            ) : (
              <span />
            )}
          </div>
        ))}
      </div>
    </div>
  );
}


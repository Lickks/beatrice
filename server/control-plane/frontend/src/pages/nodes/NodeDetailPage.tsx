// 页面主角：这台节点的健康，以及两个引擎的认证与版本。
// 主动作随状态变：待批准 → 批准；离线 → 立即采集；引擎认证异常 → 修复认证；有可用更新 → 升级。
import { useCallback, useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import {
  approveNodeRegistration,
  checkEngineUpdates,
  clearNodeClaudeAuth,
  clearNodeCodexAuth,
  deleteNode,
  getEngineNodeVersions,
  getNodeClaudeUsage,
  getNodeCodexUsage,
  getNodePlatformSettings,
  getNodeRuntimeSnapshot,
  listNodeRegistrations,
  listNodes,
  refuseNodeRegistration,
  syncNodeClaudeAuth,
  syncNodeCodexAuth,
  updateNode,
  verifyNodeClaudeAuth,
  verifyNodeCodexAuth,
  type AdminData,
  type ControlPlaneNode,
  type EngineKey,
  type NodeRegistration,
} from "../../api";
import { useAuth } from "../../auth";
import { fmtPercent } from "../../format";
import { NodeBar } from "./NodeBar";
import { friendlyError } from "../../errors";
import {
  BackLink,
  Copyable,
  ErrorBar,
  ImpactSheet,
  InlineText,
  MoreMenu,
  RelTime,
  StatusMark,
  Tabs,
  useToast,
  useUrlTab,
} from "../../ui";
import type { MenuItem } from "../../ui";
import { AccountsPanel } from "./NodeAccounts";
import { EnginesPanel, type EngineActionSet, type Read } from "./NodeEngines";
import { SessionsPanel } from "./NodeSessions";
import {
  AUTO_REFRESH_MS,
  ENGINES,
  ENGINE_SHORT,
  ENGINE_TITLE,
  authSummary,
  engineState,
  fmtBytes,
  hasUpdate,
  hhmmss,
  liveIndex,
  nodeStatusInfo,
  readMetrics,
  type EngineVersions,
  type Metrics,
  type Snap,
} from "./nodeData";
import "./nodes.css";

/** 本次打开页面后已做过完整探测的节点（spec 7.2：首次进入时 refresh 一次）。 */
const probed = new Set<string>();

const TABS = ["accounts", "sessions", "engines", "auth"] as const;

const STATUS_HINT: Record<string, string> = {
  degraded: "该节点状态异常，分配前请确认运行情况。",
  offline: "该节点当前离线，分配后用户将暂时无法连接。",
};
const KNOWN_STATUS = ["online", "healthy", "ready", "degraded", "offline", "disabled", "pending"];

const CLEAR_TEXT: Record<EngineKey, { body: string; undo: string }> = {
  claude: {
    body: "会清除节点上同步的 Claude 订阅登录凭据。之后要重新登录 Claude，再点「从节点 Claude 登录同步」。",
    undo: "不能撤回，之后要重新登录再同步",
  },
  codex: {
    body: "会删除节点挂载目录里的 Codex 登录文件（auth.json），订阅模式下还会停掉正在跑的 Codex 进程。之后要在物理机重新执行 codex login，再点「从节点 Codex 登录同步」。",
    undo: "不能撤回，之后要重新登录再同步",
  },
};

export function NodeDetailPage() {
  const { nodeId = "" } = useParams();
  const token = useAuth().token ?? "";
  const navigate = useNavigate();
  const notify = useToast();
  const [rawTab, setTab] = useUrlTab(TABS, "accounts");
  const tab = rawTab === "auth" ? "engines" : rawTab;

  const [nodes, setNodes] = useState<ControlPlaneNode[] | undefined>(undefined);
  const [snap, setSnap] = useState<Snap | undefined>(undefined);
  const [regs, setRegs] = useState<NodeRegistration[]>([]);
  const [versions, setVersions] = useState<EngineVersions["nodes"] | undefined>(undefined);
  const [latest, setLatest] = useState<EngineVersions["latest"]>({});
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [reading, setReading] = useState<"auto" | "full" | null>(null);
  const [pageErr, setPageErr] = useState<unknown>(null);

  const [usage, setUsage] = useState<Record<EngineKey, Read<unknown> | undefined>>({ claude: undefined, codex: undefined });
  const [settings, setSettings] = useState<Read<AdminData> | undefined>(undefined);

  const [deleteOpen, setDeleteOpen] = useState(false);
  const [delStage, setDelStage] = useState<"idle" | "disabled">("idle");
  const [clearEngine, setClearEngine] = useState<EngineKey | null>(null);
  const [busy, setBusy] = useState(false);
  const [sheetErr, setSheetErr] = useState<string | null>(null);
  const [pendingName, setPendingName] = useState<string | null>(null);

  // full（立即采集）：本节点即时探测，并刷新全部节点的引擎最新版本；auto：只读心跳快照。
  const readOnce = useCallback(
    async (all: boolean, refresh: boolean) => {
      setReading(all || refresh ? "full" : "auto");
      try {
        const list = await listNodes(token);
        const snapOf = async (id: string, force: boolean): Promise<Snap> => {
          try {
            return { data: await getNodeRuntimeSnapshot(token, id, force ? true : undefined) };
          } catch (e) {
            return { error: friendlyError(e) };
          }
        };
        let s: Snap | undefined;
        if (all) {
          const results = await Promise.all(list.map((n) => snapOf(n.id, true)));
          s = results[list.findIndex((n) => n.id === nodeId)];
        } else if (list.some((n) => n.id === nodeId)) {
          s = await snapOf(nodeId, refresh);
        }
        const r = await listNodeRegistrations(token);
        const ver = await getEngineNodeVersions(token);
        const lt = all ? (await checkEngineUpdates(token)).versions : undefined;
        setNodes(list);
        setSnap(s);
        setRegs(r);
        setVersions(ver.nodes);
        if (lt) setLatest(lt);
        setUpdatedAt(new Date());
        setPageErr(null);
      } catch (e) {
        setPageErr(e);
      } finally {
        setReading(null);
      }
    },
    [token, nodeId]
  );

  // 引擎认证、订阅余量、节点设置（含模型目录）。fresh：刷新订阅余量。
  const loadEngineInfo = useCallback(
    async (fresh: boolean) => {
      // 引擎状态（engines.<引擎>）、账号池、模型目录都在节点设置里。
      const [st, cu, xu] = await Promise.allSettled([
        getNodePlatformSettings(token, nodeId, fresh),
        getNodeClaudeUsage(token, nodeId, fresh),
        getNodeCodexUsage(token, nodeId),
      ]);
      const read = <T,>(res: PromiseSettledResult<T>): Read<T> =>
        res.status === "fulfilled" ? { data: res.value } : { error: friendlyError(res.reason) };
      setSettings(read<AdminData>(st));
      setUsage({ claude: read<unknown>(cu), codex: read<unknown>(xu) });
    },
    [token, nodeId]
  );

  useEffect(() => {
    const first = !probed.has(nodeId);
    probed.add(nodeId);
    void readOnce(false, first);
  }, [readOnce, nodeId]);

  useEffect(() => {
    void loadEngineInfo(false);
  }, [loadEngineInfo]);

  // 自动刷新：每 60 秒，页面可见时；回到前台补读一次；暂停后不再自动刷新。
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void readOnce(false, false);
    }, AUTO_REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void readOnce(false, false);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [readOnce]);

  const selfRefresh = () => void readOnce(false, true);
  const node = nodes?.find((n) => n.id === nodeId);
  const reg = regs.find((r) => r.node_id === nodeId);
  // 后端在节点记录上也可能带 pending（NodeStatus 类型未列出），按字符串比较。
  const pending = !!reg || (node?.status as string | undefined) === "pending";
  const m: Metrics | null = node ? readMetrics(node, snap, new Date()) : null;
  const notFound = nodes !== undefined && !node && !reg;
  const mgmtUrl = typeof node?.management_url === "string" ? node.management_url : "";

  const versionOf = (e: EngineKey): string | null => versions?.[nodeId]?.[e] ?? null;
  const updateOf = (e: EngineKey): boolean => hasUpdate(versionOf(e), latest[e]);
  const brokenEngines = ENGINES.filter((e) => authSummary(engineState(settings?.data, e)).abnormal);
  // 头部主动作已是「修复该引擎认证」时，引擎格里不再重复这个动作。
  const headerRepairEngine: EngineKey | null =
    !pending && node?.status !== "offline" && brokenEngines.length > 0 ? brokenEngines[0] : null;

  async function syncAuth(e: EngineKey) {
    try {
      if (e === "claude") await syncNodeClaudeAuth(token, nodeId);
      else await syncNodeCodexAuth(token, nodeId);
      notify({ text: `已从节点 ${ENGINE_SHORT[e]} 登录同步凭据` });
      void loadEngineInfo(false);
    } catch (err) {
      notify({ text: friendlyError(err), tone: "error" });
    }
  }

  async function verifyAuth(e: EngineKey) {
    try {
      if (e === "claude") {
        await verifyNodeClaudeAuth(token, nodeId);
        notify({ text: `${ENGINE_SHORT.claude} 凭据验证通过` });
      } else {
        const res = await verifyNodeCodexAuth(token, nodeId);
        if (!res.verify?.ok) throw new Error(`Codex 凭据验证失败：${res.verify?.detail ?? "未知原因"}`);
        notify({ text: `${ENGINE_SHORT.codex} 凭据验证通过` });
      }
      void loadEngineInfo(false);
    } catch (err) {
      notify({ text: friendlyError(err), tone: "error" });
    }
  }

  function actionsOf(e: EngineKey): EngineActionSet {
    const upd = updateOf(e);
    const broken = authSummary(engineState(settings?.data, e)).abnormal;
    const short = ENGINE_SHORT[e];
    const primary = headerRepairEngine === e ? null : upd
      ? { label: "更新…", onClick: () => navigate(`/upgrades?node=${nodeId}&engine=${e}`) }
      : broken
        ? { label: `从节点 ${short} 登录同步`, onClick: () => void syncAuth(e) }
        : { label: "验证凭据", onClick: () => void verifyAuth(e) };
    const menu: MenuItem[] = [
      { key: "sync", label: `从节点 ${short} 登录同步`, onSelect: () => void syncAuth(e) },
      ...(upd ? [{ key: "verify", label: "验证凭据", onSelect: () => void verifyAuth(e) }] : []),
      {
        key: "clear",
        label: "清除凭据",
        danger: true,
        onSelect: () => {
          setSheetErr(null);
          setClearEngine(e);
        },
      },
      { key: "refresh", label: "刷新", onSelect: () => void loadEngineInfo(true) },
    ];
    return { primary, menu };
  }

  // 页头主动作（按状态）。
  type Primary = { kind: "approve" | "collect" | "repair" | "upgrade"; label: string; onClick: () => void };
  const primary: Primary = pending
    ? { kind: "approve", label: "批准", onClick: () => void approvePending() }
    : node?.status === "offline"
      ? { kind: "collect", label: "立即采集", onClick: selfRefresh }
      : brokenEngines.length > 0
        ? {
            kind: "repair",
            label: `修复 ${ENGINE_SHORT[brokenEngines[0]]} 认证`,
            onClick: () => void syncAuth(brokenEngines[0]),
          }
        : ENGINES.some((e) => updateOf(e))
          ? {
              kind: "upgrade",
              label: "升级…",
              onClick: () => navigate(`/upgrades?node=${nodeId}&action=image`),
            }
          : { kind: "collect", label: "立即采集", onClick: selfRefresh };

  async function approvePending() {
    if (!reg) return;
    const name = (pendingName ?? reg.name ?? "").trim();
    if (!name) return;
    try {
      await approveNodeRegistration(token, nodeId, name);
      notify({ text: "已批准，节点可以使用了" });
      void readOnce(false, false);
    } catch (err) {
      notify({ text: friendlyError(err), tone: "error" });
    }
  }

  async function refusePending() {
    try {
      await refuseNodeRegistration(token, nodeId);
      notify({ text: "已拒绝，不会创建节点" });
      navigate("/nodes");
    } catch (err) {
      notify({ text: friendlyError(err), tone: "error" });
    }
  }

  // 删除节点两步：先停用，再删除。第二步失败停在「已停用，删除未完成」，给重试。
  async function doDelete() {
    setBusy(true);
    setSheetErr(null);
    let disabled = delStage === "disabled";
    try {
      if (!disabled && node?.status !== "disabled") {
        await updateNode(token, nodeId, { status: "disabled" });
      }
      disabled = true;
      setDelStage("disabled");
      await deleteNode(token, nodeId);
      notify({ text: "节点已删除" });
      setDeleteOpen(false);
      navigate("/nodes");
    } catch (err) {
      const msg = friendlyError(err);
      setSheetErr(disabled ? `已停用，删除未完成：${msg}` : msg);
    } finally {
      setBusy(false);
    }
  }

  async function doClear() {
    if (!clearEngine) return;
    setBusy(true);
    setSheetErr(null);
    try {
      if (clearEngine === "claude") await clearNodeClaudeAuth(token, nodeId);
      else await clearNodeCodexAuth(token, nodeId);
      notify({ text: `${ENGINE_SHORT[clearEngine]} 凭据已清除` });
      setClearEngine(null);
      void loadEngineInfo(false);
    } catch (err) {
      setSheetErr(friendlyError(err));
    } finally {
      setBusy(false);
    }
  }

  if (nodes === undefined && !pageErr) {
    return <div className="node-page muted">加载中…</div>;
  }
  if (notFound) {
    return (
      <div className="node-page">
        <BackLink to="/nodes">节点</BackLink>
        <p className="muted">没有找到这个节点，可能已被删除。</p>
      </div>
    );
  }

  const info = nodeStatusInfo(pending ? "pending" : node?.status);
  const userCount = node?.users_count ?? m?.users ?? 0;
  const deleteBlock = node?.status === "online" ? "在线节点不能删除，先停掉节点服务" : userCount > 0 ? `节点上还有 ${userCount} 个账号，先迁走` : undefined;

  const renderEngineTile = (e: EngineKey) => {
    const acts = actionsOf(e);
    const sum = authSummary(engineState(settings?.data, e));
    return (
      <div className="node-cell node-cell-engine" key={e}>
        <div className="node-cell-label">{ENGINE_TITLE[e]}</div>
        <div className="node-cell-line">
          <span className="mono">{versionOf(e) || "版本未知"}</span>
          {updateOf(e) && <span className="muted">{`可更新到 ${latest[e]}`}</span>}
        </div>
        <div className="node-cell-line">
          {!sum.known ? (
            <StatusMark tone="off">认证状态未知</StatusMark>
          ) : sum.ready ? (
            <StatusMark tone="ok">{`${sum.mode} · 就绪`}</StatusMark>
          ) : (
            <StatusMark tone="bad">{`${sum.mode} · 故障`}</StatusMark>
          )}
        </div>
        <div className="node-cell-actions">
          {acts.primary && (
            <button type="button" className="btn" onClick={acts.primary.onClick}>
              {acts.primary.label}
            </button>
          )}
          <MoreMenu items={acts.menu} label={`${ENGINE_SHORT[e]} 的更多操作`} />
        </div>
      </div>
    );
  };

  // 配置同步（spec 7.5）
  const applied = node?.applied_config_revision ?? null;
  const desired = node?.desired_config_revision ?? null;
  const syncFailed = node?.config_sync_status === "failed";
  const revisionGap = applied != null && desired != null && applied !== desired;
  const syncIssues: string[] = [];
  if (node?.config_sync_error) syncIssues.push(`平台配置未同步到该节点：${node.config_sync_error}`);
  if (revisionGap) {
    syncIssues.push(`平台配置未同步到该节点：节点停在 r${applied}，目标 r${desired}。该节点上的账号暂时不能迁移。`);
  }
  if (syncFailed) syncIssues.push("平台配置未同步到该节点：最近一次应用失败。该节点上的账号暂时不能迁移。");
  const syncStatusText = node?.config_sync_error || revisionGap ? "未同步" : syncFailed ? "失败" : "已同步";

  const hint = node
    ? (STATUS_HINT[node.status] ?? (KNOWN_STATUS.includes(node.status) ? undefined : "该节点状态未知，分配前请确认运行情况。"))
    : undefined;

  const clearText = clearEngine ? CLEAR_TEXT[clearEngine] : null;

  return (
    <div className="node-page">
      <BackLink to="/nodes">节点</BackLink>

      <header className="node-head">
        <div className="node-head-main">
          {pending && reg ? (
            <input
              className="input node-title-input"
              aria-label="节点名称"
              value={pendingName ?? reg.name ?? ""}
              onChange={(e) => setPendingName(e.target.value)}
            />
          ) : (
            <div className="node-title">
              <InlineText
                label="节点名"
                value={node?.name ?? ""}
                onSave={async (next) => {
                  const name = next.trim();
                  if (!name) throw new Error("节点名称不能为空");
                  await updateNode(token, nodeId, { name });
                  notify({ text: "已保存节点配置" });
                  void readOnce(false, false);
                }}
              />
            </div>
          )}
          <span className="node-head-line">
            <StatusMark tone={info.tone}>{info.text}</StatusMark>
            {m?.stale && (
              <span title="超过 30 秒没更新，点「立即采集」重新拉取">
                <StatusMark tone="warn">快照已过期</StatusMark>
              </span>
            )}
            {hint && <span className={`muted node-hint`}>{hint}</span>}
            {node && (
              <span className="muted">
                心跳 <RelTime value={node.last_heartbeat_at} />
              </span>
            )}
          </span>
          <span className="node-head-line">
            {pending && reg ? (
              <span className="mono muted">{reg.public_url || "无地址"}</span>
            ) : (
              <span title="客户端直连节点用这个地址，填错会导致能登录但发不出消息。留空表示未配置。">
                <InlineText
                  label="公开地址"
                  placeholder="未配置公开地址 · 点击填写"
                  value={node?.public_url ?? ""}
                  onSave={async (next) => {
                    await updateNode(token, nodeId, { public_url: next.trim() || null });
                    notify({ text: "已保存节点配置" });
                    void readOnce(false, false);
                  }}
                />
              </span>
            )}
            {!pending && node?.public_url ? <Copyable value={node.public_url}>复制地址</Copyable> : null}
            {!pending && mgmtUrl && mgmtUrl !== node?.public_url ? (
              <span className="muted">
                管理地址 <span className="mono">{mgmtUrl}</span>
              </span>
            ) : null}
          </span>
        </div>

        <div className="node-head-actions">
          {pending && reg ? (
            <>
              <button type="button" className="btn" onClick={() => void refusePending()}>
                拒绝
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={!(pendingName ?? reg.name ?? "").trim()}
                onClick={() => void approvePending()}
              >
                批准
              </button>
            </>
          ) : (
            <>
              {primary.kind !== "collect" && (
                <button type="button" className="btn" disabled={reading !== null} onClick={selfRefresh}>
                  立即采集
                </button>
              )}
              {primary.kind !== "upgrade" && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => navigate(`/upgrades?node=${nodeId}&action=image`)}
                >
                  升级…
                </button>
              )}
              <button type="button" className="btn btn-primary" onClick={primary.onClick}>
                {primary.kind === "collect" && reading === "full" ? "采集中…" : primary.label}
              </button>
              <MoreMenu
                label="节点的更多操作"
                items={[
                  {
                    key: "versions",
                    label: "引擎版本与更新",
                    onSelect: () => navigate(`/upgrades?node=${nodeId}`),
                  },
                  {
                    key: "delete",
                    label: "删除节点…",
                    danger: true,
                    disabled: !!deleteBlock,
                    disabledReason: deleteBlock,
                    onSelect: () => {
                      setDelStage("idle");
                      setSheetErr(null);
                      setDeleteOpen(true);
                    },
                  },
                ]}
              />
            </>
          )}
        </div>
      </header>

      <div className="node-refresh-line">
        <span className="muted">
          {`${reading ? "更新中" : "自动更新"}${updatedAt ? ` · ${hhmmss(updatedAt)}` : ""}`}
        </span>
      </div>

      {pageErr ? <ErrorBar error={new Error(`本页操作失败：${friendlyError(pageErr)}`)} onRetry={selfRefresh} /> : null}
      {snap?.error && !pending ? (
        <ErrorBar error={new Error(`运行数据不可用：${snap.error}`)} onRetry={selfRefresh} />
      ) : null}

      {pending && !node ? (
        <p className="muted node-pending-note">节点还没有批准接入，批准后才能使用。</p>
      ) : (
        m && (
          <>
            <section className="node-resources">
              <div className="node-cells">
                <div className="node-cell">
                  <div className="node-cell-label">CPU</div>
                  <NodeBar value={m.cpu} text={m.cpu == null ? "" : fmtPercent(m.cpu)} />
                </div>
                <div className="node-cell">
                  <div className="node-cell-label">内存</div>
                  <NodeBar value={m.mem} text={m.mem == null ? "" : fmtPercent(m.mem)} />
                  <span className="muted node-cell-sub">{`${fmtBytes(m.memUsed)} / ${fmtBytes(m.memTotal)}`}</span>
                </div>
                <div className="node-cell">
                  <div className="node-cell-label">磁盘</div>
                  <NodeBar value={m.disk} text={m.disk == null ? "" : fmtPercent(m.disk)} />
                  <span className="muted node-cell-sub">{`${fmtBytes(m.diskUsed)} / ${fmtBytes(m.diskTotal)}`}</span>
                </div>
                {ENGINES.map(renderEngineTile)}
              </div>
              <div className="node-counts">
                <button type="button" className="link" onClick={() => setTab("sessions")}>
                  {`运行中会话 ${m.sessions ?? "—"}`}
                </button>
                <button type="button" className="link" onClick={() => setTab("accounts")}>
                  {`Agent 进程 ${m.processes ?? "—"}`}
                </button>
                <span className="muted">{m.collectedAt ? <>资源采集于 <RelTime value={m.collectedAt} /></> : "资源采集时间未知"}</span>
                {m.stale && <span className="tone-warn">超过 30 秒没更新</span>}
              </div>
            </section>

            <section className="node-attrs-block">
              <div className="node-block-head">
                <h2>节点</h2>
                <span className="muted">平台配置下发状态</span>
              </div>
              <dl className="node-attrs">
                <div>
                  <dt>节点 ID</dt>
                  <dd>
                    <Copyable value={node?.id ?? nodeId} mono>
                      {node?.id ?? nodeId}
                    </Copyable>
                  </dd>
                </div>
                <div>
                  <dt>节点镜像版本</dt>
                  <dd>{node?.server_version || node?.version || "未知"}</dd>
                </div>
                <div>
                  <dt>创建时间</dt>
                  <dd>
                    <RelTime value={node?.created_at} />
                  </dd>
                </div>
                <div>
                  <dt>配置同步</dt>
                  <dd>
                    {syncStatusText === "已同步" ? (
                      <StatusMark tone="ok">{syncStatusText}</StatusMark>
                    ) : (
                      <StatusMark tone={syncStatusText === "失败" ? "bad" : "warn"}>{syncStatusText}</StatusMark>
                    )}
                  </dd>
                </div>
                <div>
                  <dt>配置版本</dt>
                  <dd>{applied != null && desired != null ? `节点 r${applied} / 目标 r${desired}` : "不可用"}</dd>
                </div>
                <div>
                  <dt>最近应用</dt>
                  <dd>
                    <RelTime value={node?.config_applied_at} />
                  </dd>
                </div>
              </dl>
              {syncIssues.map((t) => (
                <p key={t} className="tone-warn node-sync-issue">
                  {t}
                </p>
              ))}
              <p className="muted">控制面把平台配置下发到节点；没同步完成时该节点上的账号不能迁移。</p>
            </section>

            <Tabs
              label="节点分区"
              value={tab}
              onChange={setTab}
              items={[
                { key: "accounts", label: `账号 ${m.users ?? "—"}` },
                { key: "sessions", label: "会话" },
                { key: "engines", label: "引擎与认证" },
              ]}
            />

            {tab === "accounts" && (
              <AccountsPanel snap={snap} />
            )}
            {tab === "sessions" && <SessionsPanel key={nodeId} nodeId={nodeId} live={liveIndex(snap)} />}
            {tab === "engines" && (
              <EnginesPanel
                nodeId={nodeId}
                usage={usage}
                settings={settings}
                versionOf={versionOf}
                updateOf={updateOf}
                targetOf={(e) => latest[e]}
                actionsOf={actionsOf}
                onCatalogChanged={() => void loadEngineInfo(false)}
              />
            )}
          </>
        )
      )}

      <ImpactSheet
        open={deleteOpen}
        title={`删除节点 ${node?.name ?? ""}？`}
        onClose={() => {
          if (!busy) setDeleteOpen(false);
        }}
        busy={busy}
        who={`节点 ${node?.name ?? ""}`}
        what="节点记录和它的接入凭证"
        undo="不能撤回"
        now={busy ? "处理中" : delStage === "disabled" && sheetErr ? "已停用，删除未完成" : "未开始"}
        confirmName={node?.name}
        error={sheetErr}
        primary={{
          label: delStage === "disabled" ? "重试删除" : "永久删除",
          danger: true,
          disabled: busy,
          onClick: () => void doDelete(),
        }}
      >
        <p>节点记录和它的接入凭证一起删除，不可恢复。节点服务之后再报到，会重新进入待审批。</p>
      </ImpactSheet>

      <ImpactSheet
        open={!!clearEngine}
        title={clearEngine ? `清除节点 ${ENGINE_SHORT[clearEngine]} 登录？` : ""}
        onClose={() => {
          if (!busy) setClearEngine(null);
        }}
        busy={busy}
        who={`节点 ${node?.name ?? ""}`}
        what={clearEngine ? `节点上同步的 ${ENGINE_SHORT[clearEngine]} 登录凭据` : ""}
        undo={clearText?.undo ?? ""}
        now={busy ? "处理中" : "未开始"}
        error={sheetErr}
        primary={{ label: "确认清除", danger: true, disabled: busy, onClick: () => void doClear() }}
      >
        <p>{clearText?.body ?? ""}</p>
      </ImpactSheet>
    </div>
  );
}

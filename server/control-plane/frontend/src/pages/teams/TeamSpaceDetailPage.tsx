// 页面主角：这个团队空间有没有负责人、有没有员工被卡住。
// 主动作：转交 owner（有风险时）；员工行的「⋯」处理单个数字员工。
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  archiveTeamEmployee,
  deleteTeamEmployee,
  deleteTeamSpace,
  getTeamSpace,
  listOperators,
  restoreTeamEmployee,
  setTeamMemberRole,
  transferTeamEmployee,
  type ControlPlaneOperator,
  type TeamSpaceDetail,
  type TeamSpaceEmployee,
  type TeamSpaceMember,
} from "../../api";
import { useAuth } from "../../auth";
import { friendlyError } from "../../errors";
import {
  BackLink,
  ErrorBar,
  ImpactSheet,
  InlineSelect,
  MoreMenu,
  PageHeader,
  ReadingLine,
  RelTime,
  StatusMark,
  Table,
  useToast,
} from "../../ui";
import type { Column, MenuItem } from "../../ui";
import { accessText, costText, lifecycleText, tokenText } from "./teamFormat";
import "./teams.css";

const ROLE_LABEL: Record<TeamSpaceMember["role"], string> = { owner: "owner", admin: "管理员", member: "成员" };

type Sheet =
  | { kind: "owner" }
  | { kind: "transfer"; emp: TeamSpaceEmployee }
  | { kind: "archive"; emp: TeamSpaceEmployee }
  | { kind: "delete-emp"; emp: TeamSpaceEmployee }
  | { kind: "delete-space" }
  | null;

export function TeamSpaceDetailPage() {
  const { spaceId = "" } = useParams();
  const token = useAuth().token ?? "";
  const navigate = useNavigate();
  const notify = useToast();

  const [detail, setDetail] = useState<TeamSpaceDetail | null>(null);
  const detailRef = useRef<TeamSpaceDetail | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadErr, setLoadErr] = useState<unknown>(null);
  const [refreshErr, setRefreshErr] = useState<unknown>(null);

  const [sheet, setSheet] = useState<Sheet>(null);
  const [pick, setPick] = useState("");
  const [busy, setBusy] = useState(false);
  const [sheetErr, setSheetErr] = useState<string | null>(null);
  const [humans, setHumans] = useState<ControlPlaneOperator[] | null>(null);

  const reload = useCallback(() => {
    getTeamSpace(token, spaceId)
      .then((d) => {
        detailRef.current = d;
        setDetail(d);
        setLoadErr(null);
        setRefreshErr(null);
      })
      .catch((e) => {
        if (detailRef.current) setRefreshErr(e);
        else setLoadErr(e);
      })
      .finally(() => setLoaded(true));
  }, [token, spaceId]);

  useEffect(() => {
    detailRef.current = null;
    setDetail(null);
    setLoaded(false);
    setLoadErr(null);
    setRefreshErr(null);
    reload();
  }, [reload]);

  const members = detail?.members ?? [];
  const employees = detail?.employees ?? [];
  const space = detail?.space;

  function openSheet(next: Sheet) {
    setPick("");
    setSheetErr(null);
    setSheet(next);
    setHumans(null);
    if (next?.kind === "owner") {
      listOperators(token)
        .then(setHumans)
        .catch((e) => setSheetErr(friendlyError(e)));
    }
  }

  function closeSheet() {
    if (busy) return;
    setSheet(null);
    setSheetErr(null);
  }

  async function run(fn: () => Promise<unknown>, okText: string) {
    setBusy(true);
    setSheetErr(null);
    try {
      await fn();
      notify({ text: okText });
      setSheet(null);
      reload();
    } catch (e) {
      setSheetErr(friendlyError(e));
    } finally {
      setBusy(false);
    }
  }

  // 转交 owner 的候选：启用中的真人账号，排除已是 owner 的人。
  const ownerIds = new Set(members.filter((m) => m.role === "owner").map((m) => m.user_id));
  const ownerOptions = (humans ?? [])
    .filter((o) => o.kind !== "ai" && o.active && !ownerIds.has(o.id))
    .map((o) => {
      const name = o.display_name || o.username;
      const member = members.find((m) => m.user_id === o.id);
      return {
        value: o.id,
        label: `${name}（${o.username}）${member ? `· 现为${ROLE_LABEL[member.role]}` : "· 非成员，将加入"}`,
      };
    });

  // 员工转交的候选：当前空间启用中的成员，排除当前所有者。
  const transferTargets = (emp: TeamSpaceEmployee) =>
    members.filter((m) => m.active && m.user_id !== emp.owner_id);

  const sheetTitle = (() => {
    switch (sheet?.kind) {
      case "owner":
        return "转交 owner";
      case "transfer":
        return "转交数字员工";
      case "archive":
        return "归档数字员工";
      case "delete-emp":
        return "删除数字员工";
      case "delete-space":
        return "删除团队空间";
      default:
        return "";
    }
  })();

  function employeeMenu(e: TeamSpaceEmployee): MenuItem[] {
    const canTransfer = transferTargets(e).length > 0;
    return [
      {
        key: "transfer",
        label: "转交…",
        disabled: !canTransfer,
        disabledReason: "没有其他启用中的成员可以接手",
        onSelect: () => openSheet({ kind: "transfer", emp: e }),
      },
      e.state === "archived"
        ? {
            key: "restore",
            label: "恢复",
            onSelect: () => {
              restoreTeamEmployee(token, e.id)
                .then(() => {
                  notify({ text: "已恢复" });
                  reload();
                })
                .catch((err) => notify({ text: friendlyError(err), tone: "error" }));
            },
          }
        : { key: "archive", label: "归档", onSelect: () => openSheet({ kind: "archive", emp: e }) },
      { key: "delete", label: "删除", danger: true, onSelect: () => openSheet({ kind: "delete-emp", emp: e }) },
    ];
  }

  const memberColumns: Column<TeamSpaceMember>[] = [
    {
      key: "name",
      title: "显示名",
      priority: 1,
      render: (m) => <Link to={`/operators/${m.user_id}`}>{m.name}</Link>,
    },
    { key: "username", title: "登录名", priority: 2, render: (m) => <span className="mono">{m.username}</span> },
    {
      key: "role",
      title: "角色",
      priority: 1,
      render: (m) => (
        <InlineSelect
          label={`${m.name} 的角色`}
          value={m.role}
          options={[
            { value: "owner", label: "owner" },
            { value: "admin", label: "管理员" },
            { value: "member", label: "成员" },
          ]}
          onSave={async (next) => {
            await setTeamMemberRole(token, spaceId, m.user_id, next as TeamSpaceMember["role"]);
            notify({ text: "角色已更新" });
            reload();
          }}
        />
      ),
    },
    {
      key: "lifecycle",
      title: "账号状态",
      priority: 3,
      render: (m) => {
        const text = lifecycleText(m.lifecycle);
        return <StatusMark tone={text === "启用" ? "ok" : "off"}>{text}</StatusMark>;
      },
    },
    { key: "joined", title: "加入时间", priority: 3, render: (m) => <RelTime value={m.joined_at} /> },
  ];

  const employeeColumns: Column<TeamSpaceEmployee>[] = [
    {
      key: "name",
      title: "名字",
      priority: 1,
      render: (e) => <Link to={`/operators/${e.id}`}>{e.name}</Link>,
    },
    {
      key: "owner",
      title: "所有者",
      priority: 2,
      render: (e) => (
        <>
          {e.owner_name}
          {!e.owner_ok && (
            <span
              className="tone-warn team-owner-off"
              title="所有者已停用或已不是该空间成员，需要转交"
            >
              {" ▲ 所有者已停用"}
            </span>
          )}
        </>
      ),
    },
    { key: "access", title: "访问范围", priority: 3, render: (e) => accessText(e.access) },
    { key: "model", title: "引擎 · 模型", priority: 3, render: (e) => `${e.engine} · ${e.model}` },
    {
      key: "node",
      title: "节点",
      priority: 3,
      render: (e) =>
        e.home_node_id ? <Link to={`/nodes/${e.home_node_id}`}>{e.home_node_name || e.home_node_id}</Link> : "未分配",
    },
    {
      key: "state",
      title: "状态",
      priority: 2,
      render: (e) =>
        e.state === "archived" ? <StatusMark tone="off">已归档</StatusMark> : <StatusMark tone="ok">正常</StatusMark>,
    },
    { key: "last", title: "最近运行", priority: 4, render: (e) => <RelTime value={e.last_run_at} /> },
    { key: "runs30", title: "30 天运行", align: "right", priority: 4, render: (e) => e.runs_30d },
    { key: "active", title: "进行中", align: "right", priority: 4, render: (e) => e.active_runs },
    {
      key: "more",
      title: "",
      align: "right",
      priority: 1,
      render: (e) => <MoreMenu items={employeeMenu(e)} label={`${e.name} 的操作`} />,
    },
  ];

  if (!loaded && !detail) {
    return <div className="team-page muted">加载中…</div>;
  }
  if (!detail || !space) {
    return (
      <div className="team-page">
        <BackLink to="/teams">团队空间</BackLink>
        <div className="team-inline-error">
          <span className="tone-bad">
            {`■ 读取团队空间失败：${friendlyError(loadErr)}。可能已被删除，或链接不对。`}
          </span>
          <button type="button" className="link" onClick={reload}>
            重试
          </button>
        </div>
      </div>
    );
  }

  const ownersText = space.owners.length
    ? space.owners.map((o) => `${o.name}${o.active ? "" : "（已停用）"}`).join("、")
    : "无";
  const sheetPrimaryDisabled = busy || (sheet?.kind === "owner" && !pick);
  const transferChoices = sheet?.kind === "transfer" ? transferTargets(sheet.emp) : [];

  return (
    <div className="team-page">
      <BackLink to="/teams">团队空间</BackLink>
      <PageHeader
        title={space.name}
        actions={
          <>
            <button type="button" className="btn" onClick={() => openSheet({ kind: "owner" })}>
              转交 owner…
            </button>
            <button type="button" className="btn" onClick={reload}>
              刷新
            </button>
            <MoreMenu
              label="团队空间的更多操作"
              items={[
                {
                  key: "delete-space",
                  label: "删除团队空间",
                  danger: true,
                  onSelect: () => openSheet({ kind: "delete-space" }),
                },
              ]}
            />
          </>
        }
      />

      <div className="team-readout-row">
        <ReadingLine
          items={[
            { key: "members", label: "成员", value: space.member_count },
            {
              key: "employees",
              label: "数字员工",
              value: (
                <>
                  {space.employee_count}
                  {space.archived_employee_count > 0 && (
                    <span className="reading-note">{`（另有 ${space.archived_employee_count} 个已归档）`}</span>
                  )}
                </>
              ),
            },
            { key: "runs", label: "近 7 天运行", value: space.runs_7d },
            {
              key: "failed",
              label: "失败",
              value:
                space.failed_runs_7d > 0 ? <StatusMark tone="bad">{String(space.failed_runs_7d)}</StatusMark> : space.failed_runs_7d,
            },
            { key: "tokens", label: "近 7 天 Token", value: tokenText(space.tokens_7d) },
            { key: "cost", label: "费用", value: costText(space.cost_7d) },
          ]}
        />
      </div>
      <div className="team-meta">
        <span>
          slug <span className="mono">{space.slug}</span>
        </span>
        <span>
          创建于 <RelTime value={space.created_at} />
        </span>
        <span>所有者 {ownersText}</span>
      </div>

      {refreshErr ? (
        <ErrorBar error={new Error(`刷新团队空间失败：${friendlyError(refreshErr)}`)} onRetry={reload} />
      ) : null}


      {space.no_active_owner && (
        <div className="team-risk">
          <StatusMark tone="warn">没有可用的 owner</StatusMark>
          <p className="muted">用「转交 owner…」选一位启用中的真人账号。</p>
        </div>
      )}
      {space.stuck_employee_count > 0 && (
        <div className="team-risk">
          <StatusMark tone="warn">{`${space.stuck_employee_count} 个员工无人能唤醒`}</StatusMark>
          <p className="muted">
            它们的所有者已停用或不再是成员；在数字员工表里标「所有者已停用」的行，用行末「⋯」选「转交…」。
          </p>
        </div>
      )}

      <section className="team-section">
        <div className="team-block-head">
          <h2>成员</h2>
          <span className="muted">改角色立即生效；至少保留一个启用中的 owner。</span>
        </div>
        <Table<TeamSpaceMember>
          label="团队成员"
          columns={memberColumns}
          rows={members}
          rowKey={(m) => m.user_id}
          emptyText="没有成员"
        />
      </section>

      <section className="team-section">
        <div className="team-block-head">
          <h2>数字员工</h2>
          <span className="muted">含已归档。转交 / 归档 / 删除会记在团队侧的系统操作里。</span>
        </div>
        <Table<TeamSpaceEmployee>
          label="数字员工"
          columns={employeeColumns}
          rows={employees}
          rowKey={(e) => e.id}
          emptyText="这个空间没有数字员工"
        />
      </section>

      <ImpactSheet
        open={!!sheet}
        title={sheetTitle}
        onClose={closeSheet}
        busy={busy}
        who={
          sheet?.kind === "owner" || sheet?.kind === "delete-space" || !sheet
            ? space.name
            : `${sheet.emp.name}（数字员工）`
        }
        what={
          sheet?.kind === "owner"
            ? `团队空间「${space.name}」的 owner`
            : sheet?.kind === "delete-space"
              ? "任务、项目、对话"
              : sheet
                ? `所属空间 ${space.name}`
                : ""
        }
        undo={sheet?.kind === "delete-space" || sheet?.kind === "delete-emp" ? "不能撤回" : "可以再次调整"}
        now={busy ? "处理中" : "未开始"}
        confirmName={
          sheet?.kind === "delete-space"
            ? space.name
            : sheet?.kind === "delete-emp"
              ? sheet.emp.name
              : undefined
        }
        error={sheetErr}
        primary={{
          label:
            sheet?.kind === "owner"
              ? "指定为 owner"
              : sheet?.kind === "transfer"
                ? "确认转交"
                : sheet?.kind === "archive"
                  ? "归档"
                  : "确认删除",
          danger: sheet?.kind === "delete-space" || sheet?.kind === "delete-emp",
          disabled:
            sheetPrimaryDisabled ||
            (sheet?.kind === "transfer" && !pick) ||
            (sheet?.kind === "owner" && humans === null),
          onClick: () => {
            if (sheet?.kind === "owner") {
              void run(() => setTeamMemberRole(token, spaceId, pick, "owner"), "已指定 owner");
            } else if (sheet?.kind === "transfer") {
              void run(() => transferTeamEmployee(token, sheet.emp.id, pick), "已转交");
            } else if (sheet?.kind === "archive") {
              void run(() => archiveTeamEmployee(token, sheet.emp.id), "已归档");
            } else if (sheet?.kind === "delete-emp") {
              void run(() => deleteTeamEmployee(token, sheet.emp.id), "员工已删除");
            } else if (sheet?.kind === "delete-space") {
              setBusy(true);
              setSheetErr(null);
              deleteTeamSpace(token, spaceId)
                .then(() => {
                  notify({ text: "团队空间已删除" });
                  setSheet(null);
                  navigate("/teams");
                })
                .catch((e) => setSheetErr(friendlyError(e)))
                .finally(() => setBusy(false));
            }
          },
        }}
      >
        {sheet?.kind === "owner" && (
          <>
            {humans === null && !sheetErr && <p className="muted">读取账号中…</p>}
            {humans !== null && ownerOptions.length === 0 && (
              <p className="muted">没有可指定的启用中真人账号。</p>
            )}
            {ownerOptions.length > 0 && (
              <label className="team-pick">
                <span className="muted">选择新 owner</span>
                <select className="input" value={pick} onChange={(e) => setPick(e.target.value)}>
                  <option value="">请选择</option>
                  {ownerOptions.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </>
        )}
        {sheet?.kind === "transfer" && (
          <>
            <label className="team-pick">
              <span className="muted">选择接手的成员</span>
              <select className="input" value={pick} onChange={(e) => setPick(e.target.value)}>
                <option value="">请选择</option>
                {transferChoices.map((m) => (
                  <option key={m.user_id} value={m.user_id}>
                    {`${m.name}（${m.username}）`}
                  </option>
                ))}
              </select>
            </label>
            <p>转交后只有新所有者能唤醒它。</p>
          </>
        )}
        {sheet?.kind === "archive" && <p>归档后，这个数字员工在团队里保留，可以随时恢复。</p>}
        {sheet?.kind === "delete-emp" && (
          <>
            <p>{`将删除 ${sheet.emp.name}：清掉节点上的工位和 Linux 用户，不可恢复。`}</p>
            <p>它负责的未完成任务会清空负责人，它负责的自动化会暂停；历史记录里保留它的名字。</p>
          </>
        )}
        {sheet?.kind === "delete-space" && (
          <p>
            任务、项目、对话等全部删除，不可恢复。员工的 Linux 用户和工位保留，之后在「已删空间遗留的数字员工」里清理。
          </p>
        )}
      </ImpactSheet>
    </div>
  );
}


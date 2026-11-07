// 域账号：AD / LDAP 目录里的人和 Beatrice 账号的对照表。
// 每个域账号一行：已绑定 / 有同名本地账号待确认 / 未开号（管理员点「开号」选节点后才能用）。
// 未开号的可以勾选后批量开号。下面另列本地有、域里对不上的账号，手动指定它对应哪个域账号。
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { bindLdapUsers, getLdapDirectory, listNodes, type ControlPlaneNode, type LdapDirectoryEntry, type LdapUserBrief } from "../api";
import { useAuth } from "../auth";
import { EmptyState, ErrorBar, PageBody, PageHeader, Section, Segmented, StatusDot, Toolbar, toast } from "../components/ui";
import { IconRefresh, IconSearch } from "../icons";
import { message, operatorPath } from "./operatorShared";
import "../styles/accounts.css";
import BatchProvisionModal from "./operators/BatchProvisionModal";
import CreateOperatorModal from "./operators/CreateOperatorModal";

type Filter = "all" | "suggested" | "unprovisioned" | "bound";

const userLabel = (u: LdapUserBrief) => (u.display_name && u.display_name !== u.username ? `${u.username}（${u.display_name}）` : u.username);

export default function LdapDirectoryPage() {
  const { token } = useAuth();
  const navigate = useNavigate();
  const [entries, setEntries] = useState<LdapDirectoryEntry[]>([]);
  const [unmatched, setUnmatched] = useState<LdapUserBrief[]>([]);
  const [nodes, setNodes] = useState<ControlPlaneNode[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [opening, setOpening] = useState<LdapDirectoryEntry | null>(null);
  const [manual, setManual] = useState<Record<string, string>>({});
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [batch, setBatch] = useState(false);

  const load = useCallback(async () => {
    if (!token) return;
    setBusy(true);
    try {
      const [dir, nodeRows] = await Promise.all([getLdapDirectory(token), listNodes(token)]);
      setEntries(dir.entries);
      setUnmatched(dir.unmatched_users);
      setNodes(nodeRows);
      // 刷新后只留还能开号的勾选
      const openable = new Set(dir.entries.filter(canOpen).map((e) => e.ldap_username));
      setPicked((prev) => new Set([...prev].filter((n) => openable.has(n))));
      setError("");
    } catch (e) {
      setError(message(e));
    } finally {
      setLoaded(true);
      setBusy(false);
    }
  }, [token]);
  useEffect(() => void load(), [load]);

  const bind = async (bindings: { user_id: string; ldap_username: string | null }[], done: string) => {
    if (!token) return;
    setBusy(true);
    try {
      await bindLdapUsers(token, bindings);
      toast(done);
      setManual({});
      await load();
    } catch (e) {
      toast(message(e), { ms: 8000 });
      setBusy(false);
    }
  };

  const suggested = entries.filter((e) => e.suggested_user);
  const count = (f: Filter) => entries.filter((e) => matches(e, f)).length;
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries.filter((e) => matches(e, filter) && (!q || `${e.ldap_username} ${e.display_name} ${e.mail} ${e.user?.username || ""}`.toLowerCase().includes(q)));
  }, [entries, filter, query]);
  const freeNames = useMemo(() => entries.filter((e) => !e.user).map((e) => e.ldap_username), [entries]);
  const shownOpenable = shown.filter(canOpen);
  const allShownPicked = shownOpenable.length > 0 && shownOpenable.every((e) => picked.has(e.ldap_username));
  const toggle = (name: string) => setPicked((prev) => {
    const next = new Set(prev);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    return next;
  });
  const toggleAllShown = () => setPicked((prev) => {
    const next = new Set(prev);
    for (const e of shownOpenable) {
      if (allShownPicked) next.delete(e.ldap_username);
      else next.add(e.ldap_username);
    }
    return next;
  });

  return (
    <>
      <PageHeader
        title="域账号"
        count={loaded && !error ? entries.length : undefined}
        busy={busy && loaded}
        actions={
          <>
            <button type="button" className="secondary" disabled={busy} onClick={() => void load()}><IconRefresh />刷新</button>
            <button type="button" className="secondary" disabled={busy || picked.size === 0} onClick={() => setBatch(true)}>
              批量开号{picked.size > 0 && `（${picked.size}）`}
            </button>
            <button
              type="button"
              disabled={busy || suggested.length === 0}
              onClick={() => void bind(suggested.map((e) => ({ user_id: e.suggested_user!.id, ldap_username: e.ldap_username })), `已绑定 ${suggested.length} 个账号`)}
            >
              确认全部建议匹配{suggested.length > 0 && `（${suggested.length}）`}
            </button>
          </>
        }
      />
      <PageBody>
        {error && (
          <ErrorBar onRetry={() => void load()}>
            {error}
            {/LDAP is not enabled/.test(error) && <> · 先到 <Link className="link" to="/settings?section=ldap">平台设置 → LDAP 登录</Link> 配好并启用</>}
          </ErrorBar>
        )}
        {!loaded ? (
          <EmptyState loading />
        ) : !error && (
          <>
            <Section title="目录里的人" flush>
              <Toolbar end={<span className="toolbar-count">{shown.length === entries.length ? `共 ${entries.length} 个` : `筛出 ${shown.length} / ${entries.length}`}</span>}>
                <label className="input">
                  <IconSearch />
                  <input aria-label="搜索域账号" placeholder="搜索域账号 / 姓名 / 邮箱 / Beatrice 账号" value={query} onChange={(e) => setQuery(e.target.value)} />
                </label>
                <Segmented<Filter>
                  value={filter}
                  onChange={setFilter}
                  options={[
                    { value: "all", label: "全部" },
                    { value: "suggested", label: `待确认 ${count("suggested")}` },
                    { value: "unprovisioned", label: `未开号 ${count("unprovisioned")}` },
                    { value: "bound", label: `已绑定 ${count("bound")}` },
                  ]}
                />
              </Toolbar>
              {shown.length === 0 ? (
                <EmptyState>没有符合条件的域账号</EmptyState>
              ) : (
                <div className="ltable" aria-label="域账号列表">
                  <table>
                    <thead>
                      <tr>
                        <th className="ck-col" onClick={toggleAllShown} title="勾选当前列表里所有未开号的">
                          {shownOpenable.length > 0 && <span className={`ck any${allShownPicked ? " on" : ""}`} role="checkbox" aria-checked={allShownPicked} aria-label="全选未开号" />}
                        </th>
                        <th>域账号</th>
                        <th>姓名</th>
                        <th>邮箱</th>
                        <th>Beatrice 账号</th>
                        <th className="r">操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {shown.map((e) => (
                        <tr key={e.ldap_username} className={picked.has(e.ldap_username) ? "picked" : undefined}>
                          <td className="ck-col" onClick={() => canOpen(e) && toggle(e.ldap_username)}>
                            {canOpen(e) && (
                              <span className={`ck${picked.has(e.ldap_username) ? " on" : ""}${picked.size ? " any" : ""}`} role="checkbox" aria-checked={picked.has(e.ldap_username)} aria-label={`选择 ${e.ldap_username}`} />
                            )}
                          </td>
                          <td className="mono">
                            {e.ldap_username}
                            {e.disabled && <> <StatusDot tone="off">域里已停用</StatusDot></>}
                          </td>
                          <td>{e.display_name}</td>
                          <td className="muted">{e.mail || "-"}</td>
                          <td>
                            {e.user ? (
                              <Link className="acc-link" to={operatorPath(e.user.id)}>{userLabel(e.user)}</Link>
                            ) : e.suggested_user ? (
                              <StatusDot tone="warn">建议匹配 {userLabel(e.suggested_user)}</StatusDot>
                            ) : (
                              <span className="muted">未开号</span>
                            )}
                          </td>
                          <td className="r">
                            {e.user ? (
                              <button type="button" className="quiet sm" disabled={busy} onClick={() => void bind([{ user_id: e.user!.id, ldap_username: null }], `已解绑 ${e.user!.username}`)}>解绑</button>
                            ) : e.suggested_user ? (
                              <button type="button" className="secondary sm" disabled={busy} onClick={() => void bind([{ user_id: e.suggested_user!.id, ldap_username: e.ldap_username }], `已绑定 ${e.suggested_user!.username}`)}>确认绑定</button>
                            ) : (
                              <button type="button" className="secondary sm" disabled={busy || e.disabled} onClick={() => setOpening(e)}>开号</button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Section>

            <Section title="域里对不上的 Beatrice 账号" flush>
              {unmatched.length === 0 ? (
                <EmptyState>所有真人账号都已对上域账号</EmptyState>
              ) : (
                <div className="ltable" aria-label="未匹配的 Beatrice 账号">
                  <datalist id="ldap-free-names">{freeNames.map((n) => <option key={n} value={n} />)}</datalist>
                  <table>
                    <thead>
                      <tr>
                        <th>Beatrice 账号</th>
                        <th>现状</th>
                        <th>对应的域账号</th>
                        <th className="r">操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {unmatched.map((u) => (
                        <tr key={u.id}>
                          <td><Link className="acc-link" to={operatorPath(u.id)}>{userLabel(u)}</Link></td>
                          <td>{u.ldap_username ? <StatusDot tone="bad">绑的 {u.ldap_username} 在域里查不到</StatusDot> : <span className="muted">没有同名域账号，仍用本地密码</span>}</td>
                          <td>
                            <input
                              className="sinput mono"
                              list="ldap-free-names"
                              aria-label={`${u.username} 对应的域账号`}
                              placeholder="输入或选择域账号"
                              value={manual[u.id] ?? ""}
                              onChange={(ev) => setManual((m) => ({ ...m, [u.id]: ev.target.value }))}
                            />
                          </td>
                          <td className="r">
                            <button type="button" className="secondary sm" disabled={busy || !manual[u.id]?.trim()} onClick={() => void bind([{ user_id: u.id, ldap_username: manual[u.id].trim() }], `已绑定 ${u.username}`)}>绑定</button>
                            {u.ldap_username && <button type="button" className="quiet sm" disabled={busy} onClick={() => void bind([{ user_id: u.id, ldap_username: null }], `已解绑 ${u.username}`)}>解绑</button>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Section>
          </>
        )}
      </PageBody>

      {batch && token && (
        <BatchProvisionModal
          token={token}
          nodes={nodes}
          entries={entries.filter((e) => picked.has(e.ldap_username))}
          onClose={() => setBatch(false)}
          onDone={() => {
            setBatch(false);
            void load();
          }}
        />
      )}
      {opening && token && (
        <CreateOperatorModal
          token={token}
          nodes={nodes}
          ldap={{ ldap_username: opening.ldap_username, display_name: opening.display_name }}
          onClose={() => setOpening(null)}
          onCreated={(result) => {
            setOpening(null);
            toast(`已为 ${opening.ldap_username} 开号，用域密码登录`);
            if (result.id) navigate(operatorPath(result.id));
            else void load();
          }}
        />
      )}
    </>
  );
}

/** 能开号：没绑也没有同名账号，且域里没停用 */
function canOpen(e: LdapDirectoryEntry): boolean {
  return !e.user && !e.suggested_user && !e.disabled;
}

function matches(e: LdapDirectoryEntry, f: Filter): boolean {
  if (f === "suggested") return !!e.suggested_user;
  if (f === "unprovisioned") return !e.user && !e.suggested_user;
  if (f === "bound") return !!e.user;
  return true;
}

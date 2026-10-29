import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { rpc } from "../api";
import { useAuth } from "../auth";
import ConfirmDialog from "../components/ConfirmDialog";
import { Card, EmptyState, ErrorBar, PageBody, PageHeader, StatusDot } from "../components/ui";
import { IconPlus, IconRefresh } from "../icons";
import "../styles/insights.css";
import { errText } from "./insights/format";
import ReleaseEditor from "./releases/ReleaseEditor";
import { releaseList, statusOf, type Release } from "./releases/model";

/** 左边版本列表，右边编辑页；`?v=<版本>` 选中版本，`?new=1` 新建。 */
export default function ClientReleasesPage() {
  const { token } = useAuth();
  const [params, setParams] = useSearchParams();
  const [rows, setRows] = useState<Release[]>([]);
  const [currentVersion, setCurrentVersion] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [err, setErr] = useState("");
  const [dirty, setDirty] = useState(false);
  const [pending, setPending] = useState<{ v?: string; isNew?: boolean } | null>(null);

  // 草稿在前,然后是当前分发版本,其余按日期倒序
  const sorted = useMemo(() => {
    const rank = (r: Release) => (r.status === "draft" ? 0 : r.version === currentVersion ? 1 : 2);
    return [...rows].sort((a, b) => rank(a) - rank(b) || (b.date || "").localeCompare(a.date || "") || b.version.localeCompare(a.version, undefined, { numeric: true }));
  }, [rows, currentVersion]);

  const creating = params.get("new") === "1";
  const selected = creating ? null : params.get("v");

  const load = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    setErr("");
    try {
      const result = releaseList(await rpc(token, "admin_client_release_list"));
      setRows(result.items);
      setCurrentVersion(result.currentVersion);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setLoading(false);
      setLoaded(true);
    }
  }, [token]);
  useEffect(() => {
    void load();
  }, [load]);

  // 没选版本时默认落在当前分发版本(没有就列表第一条)
  useEffect(() => {
    if (!loaded || creating || selected || !rows.length) return;
    const first = rows.find((r) => r.version === currentVersion) ?? sorted[0];
    setParams({ v: first.version }, { replace: true });
  }, [loaded, creating, selected, rows, sorted, currentVersion, setParams]);

  const go = (target: { v?: string; isNew?: boolean }) => {
    if (dirty) return setPending(target);
    setDirty(false);
    setParams(target.isNew ? { new: "1" } : { v: target.v ?? "" });
  };
  const confirmLeave = () => {
    if (pending) setParams(pending.isNew ? { new: "1" } : { v: pending.v ?? "" });
    setDirty(false);
    setPending(null);
  };

  const release = selected ? rows.find((r) => r.version === selected) ?? null : null;
  const missing = Boolean(selected) && loaded && !loading && !release;

  return (
    <>
      <PageHeader
        title="客户端发版"
        busy={loading && rows.length > 0}
        actions={
          <button className="icon-btn" onClick={() => void load()} disabled={loading} title="刷新" type="button">
            <IconRefresh />
          </button>
        }
      />
      <PageBody>
        {err && <ErrorBar onRetry={() => void load()}>{err}</ErrorBar>}
        <div className="rel-layout">
          <Card pad={false} className="rel-list">
            <div className="rel-list-head">
              <button type="button" onClick={() => go({ isNew: true })}>
                <IconPlus />
                新建发版
              </button>
            </div>
            {sorted.map((r) => {
              const st = statusOf(r, r.version === currentVersion);
              return (
                <button
                  type="button"
                  key={r.version}
                  className={`rel-item${r.version === selected ? " active" : ""}`}
                  onClick={() => go({ v: r.version })}
                >
                  <span className="rel-ver">
                    <span className="mono">v{r.version}</span>
                    <span className="rel-date">{r.date}</span>
                  </span>
                  <StatusDot tone={st.tone}>{st.label}</StatusDot>
                </button>
              );
            })}
            {!rows.length && <EmptyState loading={loading}>暂无发版记录。</EmptyState>}
          </Card>

          <div className="rel-main">
            {token && creating && <ReleaseEditor key="new" token={token} release={null} currentVersion={currentVersion} onSaved={(v) => { setDirty(false); void load(); setParams({ v }); }} onChanged={() => void load()} onDirty={setDirty} />}
            {token && release && <ReleaseEditor key={release.version} token={token} release={release} currentVersion={currentVersion} onSaved={() => void load()} onChanged={() => void load()} onDirty={setDirty} />}
            {missing && <Card><EmptyState>没有找到版本 {selected}。</EmptyState></Card>}
            {!creating && !selected && loaded && !rows.length && <Card><EmptyState>还没有版本，点左上角「新建发版」。</EmptyState></Card>}
          </div>
        </div>
      </PageBody>

      <ConfirmDialog
        open={pending !== null}
        title="放弃未保存的修改"
        body="当前版本有未保存的修改，切换后会丢失。"
        confirmLabel="放弃并切换"
        danger
        onConfirm={confirmLeave}
        onCancel={() => setPending(null)}
      />
    </>
  );
}

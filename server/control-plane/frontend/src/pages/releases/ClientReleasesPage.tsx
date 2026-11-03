/**
 * 唯一主角：客户端版本清单（哪个版本在分发、哪些还是草稿）。
 * 唯一主动作：新建发版，或点一条进入版本详情。
 * 路由：无参数 = 清单；?v=<版本> = 详情；?new=1 = 新建。
 */
import { useNavigate, useSearchParams } from "react-router-dom";
import { useState } from "react";
import { listClientReleases, type ClientRelease } from "../../api";
import { useAuth } from "../../auth";
import { ErrorBar, PageHeader, ReadingLine, Segmented, StatusMark, Table, type Column } from "../../ui";
import { useRead } from "../usage/useRead";
import { ReleaseEditor } from "./ReleaseEditor";
import { countUploaded, releaseStatus, sortReleases, STATUS_TONE, statusLabel, type ReleaseStatus } from "./releaseUtil";
import "./ClientReleasesPage.css";

export function ClientReleasesPage() {
  const [sp] = useSearchParams();
  const v = sp.get("v");
  if (sp.get("new") === "1") return <ReleaseEditor key="new" version={null} isNew />;
  if (v) return <ReleaseEditor key={`v:${v}`} version={v} isNew={false} />;
  return <ReleaseList />;
}

function ReleaseList() {
  const token = useAuth().token ?? "";
  const navigate = useNavigate();
  const read = useRead(() => listClientReleases(token), [token]);
  const current = read.data?.current_version ?? null;
  const items = sortReleases<ClientRelease>(read.data?.items ?? [], current);
  const all = read.data?.items ?? [];
  const drafts = all.filter((r) => releaseStatus(r, current) === "draft").length;
  const withdrawn = all.filter((r) => releaseStatus(r, current) === "withdrawn").length;
  const [filter, setFilter] = useState<"all" | ReleaseStatus>("all");
  const shown = filter === "all" ? items : items.filter((r) => releaseStatus(r, current) === filter);

  const columns: Column<ClientRelease>[] = [
    { key: "version", title: "版本", priority: 1, render: (r) => <span className="mono">v{r.version}</span> },
    {
      key: "status",
      title: "状态",
      priority: 1,
      render: (r) => {
        const s = releaseStatus(r, current);
        return <StatusMark tone={STATUS_TONE[s]}>{statusLabel(s)}</StatusMark>;
      },
    },
    { key: "date", title: "发布日期", render: (r) => r.date || "—" },
    { key: "plat", title: "已上传平台", align: "right", render: (r) => `${countUploaded(r.assets)} / 4` },
    {
      key: "edit",
      title: "",
      render: (r) =>
        releaseStatus(r, current) === "draft" ? (
          <button
            type="button"
            className="link"
            onClick={(e) => {
              e.stopPropagation();
              navigate(`/client-releases?v=${encodeURIComponent(r.version)}`);
            }}
          >
            编辑
          </button>
        ) : null,
    },
  ];

  return (
    <>
      <PageHeader
        title="客户端发版"
        count={read.data ? items.length : undefined}
        readout={
          <ReadingLine
            items={[
              { key: "cur", label: "当前版本", value: current ? `v${current}` : "—" },
              { key: "draft", label: "草稿", value: drafts },
              { key: "wd", label: "已撤回", value: withdrawn },
              { key: "total", label: "版本总数", value: items.length },
            ]}
          />
        }
        actions={
          <>
            <button type="button" className="btn" disabled={read.loading} onClick={read.reload}>
              {read.loading && read.data ? "刷新中…" : "刷新"}
            </button>
            <button type="button" className="btn btn-primary" onClick={() => navigate("/client-releases?new=1")}>
              新建发版
            </button>
          </>
        }
      />
      {read.error !== undefined && <ErrorBar error={read.error} onRetry={read.reload} />}
      <div className="rel-filter">
        <Segmented<"all" | ReleaseStatus>
          label="版本状态"
          value={filter}
          options={[
            { value: "all", label: `全部 ${items.length}` },
            { value: "draft", label: `草稿 ${drafts}` },
            { value: "current", label: `当前版本 ${current ? 1 : 0}` },
            { value: "withdrawn", label: `已撤回 ${withdrawn}` },
          ]}
          onChange={setFilter}
        />
      </div>
      <Table<ClientRelease>
        label="版本清单"
        columns={columns}
        rows={read.data ? shown : read.error !== undefined ? [] : undefined}
        rowKey={(r) => r.version}
        onRowClick={(r) => navigate(`/client-releases?v=${encodeURIComponent(r.version)}`)}
        loading={read.loading && !read.data}
        emptyText={filter === "all" ? "还没有版本，点右上角「新建发版」。" : "没有这个状态的版本。"}
      />
    </>
  );
}

// 空间页签：浏览这个人的个人目录、勾选移到回收站或立即释放，下面是他的回收站。
import { useState } from "react";
import { Link } from "react-router-dom";
import { EmptyState } from "../../components/ui";
import SpaceBrowser, { TrashList } from "../space/SpaceBrowser";
import type { DetailCtx } from "./types";

export default function SpaceTab({ ctx }: { ctx: DetailCtx }) {
  const [rev, setRev] = useState(0);
  if (!ctx.operator.home_node_id) return <div className="acc-pane"><EmptyState>没有归属节点，没有可浏览的目录。</EmptyState></div>;
  return (
    <div className="acc-pane">
      <p className="muted">
        按清理项目批量清（临时文件、下载缓存等）请到 <Link className="link" to={`/space?users=${encodeURIComponent(ctx.operator.id)}`}>空间清理</Link>。
      </p>
      <SpaceBrowser token={ctx.token} target={{ userId: ctx.operator.id }} onCleaned={() => setRev((n) => n + 1)} />
      <TrashList token={ctx.token} userId={ctx.operator.id} rev={rev} />
    </div>
  );
}

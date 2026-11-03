import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { listNodes, type ControlPlaneNode } from "../api";
import { useAuth } from "../auth";
import { ErrorBar, PageBody, PageHeader } from "../components/ui";
import { IconRefresh } from "../icons";
import EngineMatrix from "./nodes/EngineMatrix";
import NodeImages from "./nodes/NodeImages";
import { message, useEngineVersions } from "./nodes/shared";
import "../styles/nodes.css";

type Tab = "engines" | "images";

/** 引擎与升级：引擎版本（节点 × 引擎矩阵）与节点镜像（上传、升级向导）分开两个页签。 */
export default function NodeUpgradePage() {
  const { token } = useAuth();
  const [params, setParams] = useSearchParams();
  const [nodes, setNodes] = useState<ControlPlaneNode[]>([]);
  const [error, setError] = useState("");
  const { latest, versions, checking, failure, reload } = useEngineVersions(token);
  const nodeId = params.get("node") || "";
  const tab: Tab = params.get("tab") === "images" || params.get("action") === "image" ? "images" : "engines";

  const loadNodes = useCallback(async () => {
    if (!token) return;
    try { setNodes(await listNodes(token)); } catch (reason) { setError(message(reason)); }
  }, [token]);
  useEffect(() => { void loadNodes(); }, [loadNodes]);

  const setTab = (next: Tab) => setParams((current) => {
    const copy = new URLSearchParams(current); copy.set("tab", next); copy.delete("action"); return copy;
  }, { replace: true });
  const refresh = () => { setError(""); void loadNodes(); void reload(true); };

  return <>
    <PageHeader
      title="引擎与升级"
      desc="引擎（Claude Code / Codex）版本更新，以及执行节点镜像升级"
      actions={<button type="button" className="secondary" title="刷新" onClick={refresh}><IconRefresh />刷新</button>}
    />
    <PageBody>
      {(error || failure) && <ErrorBar onRetry={refresh}>{error || failure}</ErrorBar>}
      <nav className="tabs flush" role="tablist">
        <button type="button" role="tab" aria-selected={tab === "engines"} className={`tab${tab === "engines" ? " active" : ""}`} onClick={() => setTab("engines")}>引擎版本</button>
        <button type="button" role="tab" aria-selected={tab === "images"} className={`tab${tab === "images" ? " active" : ""}`} onClick={() => setTab("images")}>节点镜像</button>
      </nav>
      {tab === "engines"
        ? <EngineMatrix nodes={nodes} latest={latest} versions={versions} checking={checking} preselect={{ nodeId, engine: params.get("engine") || "" }}
          onCheck={() => void reload(true)} onReloadVersions={reload} onError={setError} />
        : <NodeImages nodes={nodes} preselect={{ nodeId, open: params.get("action") === "image" }} onError={setError} />}
    </PageBody>
  </>;
}

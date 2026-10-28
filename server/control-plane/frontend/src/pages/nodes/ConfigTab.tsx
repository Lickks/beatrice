import { FormEvent, useEffect, useState } from "react";
import { updateNode, type ControlPlaneNode } from "../../api";
import { useAuth } from "../../auth";
import { number, time } from "../../components/nodeResources";
import { Copyable, RelTime, SettingsRow, SettingsSection, StatusDot, toast } from "../../components/ui";
import { message } from "./shared";
import { Note, Val } from "./widgets";

/**
 * 配置同步异常时的告警文案，正常（已同步）返回 null 不占版面。
 * 用户跨节点迁移的预检会因为「配置未同步完成」直接拦人（见 operator_migration），那时得有个地方看到卡在哪。
 */
export function configSyncWarning(node: ControlPlaneNode): string | null {
  const desired = number(node.desired_config_revision), applied = number(node.applied_config_revision);
  if (node.config_sync_error) return `平台配置未同步到该节点：${String(node.config_sync_error)}`;
  if (desired !== null && applied !== null && desired !== applied) return `平台配置未同步到该节点：节点停在 r${applied}，目标 r${desired}。该节点上的账号暂时不能迁移。`;
  if (node.config_sync_status === "failed") return "平台配置未同步到该节点：最近一次应用失败。该节点上的账号暂时不能迁移。";
  return null;
}

export default function ConfigTab({ node, deleteBlock, onSaved, onAskDelete }: { node: ControlPlaneNode; deleteBlock: string; onSaved: () => Promise<unknown>; onAskDelete: () => void }) {
  const { token } = useAuth();
  const [name, setName] = useState(node.name || "");
  const [publicUrl, setPublicUrl] = useState(node.public_url || "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { setName(node.name || ""); setPublicUrl(node.public_url || ""); }, [node.name, node.public_url]);
  const dirty = name.trim() !== (node.name || "") || publicUrl.trim() !== (node.public_url || "");
  const warning = configSyncWarning(node);
  const desired = number(node.desired_config_revision), applied = number(node.applied_config_revision);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true); setError("");
    try { await updateNode(token!, node.id, { name: name.trim(), public_url: publicUrl.trim() }); toast("节点配置已保存"); await onSaved(); } catch (reason) { setError(message(reason)); } finally { setBusy(false); }
  };
  return <div className="nw-tab">
    <SettingsSection title="基本信息">
      <form onSubmit={(event) => void submit(event)}>
        <SettingsRow label="节点名称"><input className="sinput nd-in" value={name} onChange={(event) => setName(event.target.value)} required aria-label="节点名称" /></SettingsRow>
        <SettingsRow label="公开地址" desc="客户端直连节点用这个地址，填错会导致能登录但发不出消息。"><input className="sinput nd-in" value={publicUrl} onChange={(event) => setPublicUrl(event.target.value)} aria-label="公开地址" placeholder="https://node.example.com" /></SettingsRow>
        {error && <div className="nd-note bad bare">{error}</div>}
        <div className="nd-save"><button type="submit" disabled={busy || !name.trim() || !dirty}>{busy ? "保存中…" : "保存配置"}</button></div>
      </form>
    </SettingsSection>

    <SettingsSection title="平台配置同步">
      <SettingsRow label="同步状态" desc="控制面把平台配置下发到节点；没同步完成时该节点上的账号不能迁移。">
        <StatusDot tone={warning ? "bad" : "ok"}>{warning ? "未同步" : node.config_sync_status === "failed" ? "失败" : "已同步"}</StatusDot>
      </SettingsRow>
      <SettingsRow label="配置版本"><Val>{applied !== null || desired !== null ? `节点 r${applied ?? "?"} / 目标 r${desired ?? "?"}` : "不可用"}</Val></SettingsRow>
      <SettingsRow label="最近应用"><Val>{node.config_applied_at ? <RelTime value={node.config_applied_at} /> : "不可用"}</Val></SettingsRow>
      <Note value={warning} />
    </SettingsSection>

    <SettingsSection title="节点信息">
      <SettingsRow label="节点 ID"><Copyable text={node.id} /></SettingsRow>
      <SettingsRow label="节点镜像版本"><Val>{node.server_version || node.version || "未知"}</Val></SettingsRow>
      <SettingsRow label="创建时间"><Val>{time(node.created_at)}</Val></SettingsRow>
    </SettingsSection>

    <SettingsSection title="删除节点">
      <SettingsRow label="删除节点" desc={deleteBlock || "节点记录和它的接入凭证一起删除，不可恢复。"}>
        <button type="button" className="danger" disabled={!!deleteBlock} title={deleteBlock || undefined} onClick={onAskDelete}>删除节点</button>
      </SettingsRow>
    </SettingsSection>
  </div>;
}

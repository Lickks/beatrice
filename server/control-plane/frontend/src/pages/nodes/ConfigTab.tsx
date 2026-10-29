import { useEffect, useState } from "react";
import { type ControlPlaneNode } from "../../api";
import { number, time } from "../../components/nodeResources";
import { Copyable, Field, Fields, RelTime, Section, SettingsRow, StatusDot, toast } from "../../components/ui";
import { Note } from "./widgets";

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

/** 节点配置：名称和公开地址的编辑、只读信息、配置同步状态和危险操作。 */
export default function ConfigTab({ node, deleteBlock, onAskDelete, onSave }: {
  node: ControlPlaneNode;
  deleteBlock: string;
  onAskDelete: () => void;
  onSave: (patch: { name?: string; public_url?: string }) => Promise<void>;
}) {
  const warning = configSyncWarning(node);
  const desired = number(node.desired_config_revision), applied = number(node.applied_config_revision);
  const [name, setName] = useState(node.name);
  const [publicUrl, setPublicUrl] = useState(node.public_url || "");
  const [saving, setSaving] = useState(false);
  useEffect(() => { setName(node.name); setPublicUrl(node.public_url || ""); }, [node.id, node.name, node.public_url]);
  const patch: { name?: string; public_url?: string } = {};
  if (name.trim() !== node.name) patch.name = name.trim();
  if (publicUrl.trim() !== (node.public_url || "")) patch.public_url = publicUrl.trim();
  const dirty = Object.keys(patch).length > 0;
  const save = async () => {
    if (!name.trim()) { toast("节点名称不能为空"); return; }
    setSaving(true);
    try { await onSave(patch); toast("已保存节点配置"); }
    catch (err) { toast(err instanceof Error ? err.message : String(err), { ms: 8000 }); }
    finally { setSaving(false); }
  };
  return <div className="nw-tab narrow">
    <Section title="基本信息" flush actions={dirty ? <>
      <button type="button" className="quiet" disabled={saving} onClick={() => { setName(node.name); setPublicUrl(node.public_url || ""); }}>放弃</button>
      <button type="button" className="cta" disabled={saving} onClick={() => void save()}>{saving ? "保存中…" : "保存"}</button>
    </> : undefined}>
      <form onSubmit={(e) => { e.preventDefault(); if (dirty) void save(); }}>
        <SettingsRow label="节点名称" desc="管理端和账号归属里显示的名字。">
          <input className="nw-cfg-in" value={name} onChange={(e) => setName(e.target.value)} required />
        </SettingsRow>
        <SettingsRow label="公开地址" desc="客户端直连节点用这个地址，填错会导致能登录但发不出消息。留空表示未配置。">
          <input className="nw-cfg-in mono" value={publicUrl} placeholder="http://节点地址:端口" onChange={(e) => setPublicUrl(e.target.value)} />
        </SettingsRow>
      </form>
    </Section>

    <Section title="节点信息">
      <Fields min={220}>
        <Field label="节点 ID"><Copyable text={node.id} /></Field>
        <Field label="节点镜像版本"><span className="mono">{node.server_version || node.version || "未知"}</span></Field>
        <Field label="创建时间">{time(node.created_at)}</Field>
      </Fields>
    </Section>

    <Section title="平台配置同步" desc="控制面把平台配置下发到节点；没同步完成时该节点上的账号不能迁移。">
      <Fields min={220}>
        <Field label="同步状态"><StatusDot tone={warning ? "bad" : "ok"}>{warning ? "未同步" : node.config_sync_status === "failed" ? "失败" : "已同步"}</StatusDot></Field>
        <Field label="配置版本">{applied !== null || desired !== null ? `节点 r${applied ?? "?"} / 目标 r${desired ?? "?"}` : "不可用"}</Field>
        <Field label="最近应用">{node.config_applied_at ? <RelTime value={node.config_applied_at} /> : "不可用"}</Field>
      </Fields>
      <Note value={warning} />
    </Section>

    <Section title="危险操作">
      <div className="nw-danger">
        <div><b>删除节点</b><p>{deleteBlock || "节点记录和它的接入凭证一起删除，不可恢复。"}</p></div>
        <button type="button" className="danger" disabled={!!deleteBlock} title={deleteBlock || undefined} onClick={onAskDelete}>删除节点</button>
      </div>
    </Section>
  </div>;
}

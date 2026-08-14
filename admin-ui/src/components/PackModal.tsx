import { IconClose, IconCopy, IconDownload } from "../icons";

type Pack = {
  access_token?: string;
  client_profile?: Record<string, unknown>;
  claim?: { code: string; url: string; expires_at?: string };
  token_id?: string;
  operator?: string;
};

export default function PackModal({
  pack,
  onClose,
}: {
  pack: Pack;
  onClose: () => void;
}) {
  // 客户端直接导入用的扁平 profile：server_url + access_token + operator + display_name
  const profile = pack.client_profile || {
    access_token: pack.access_token,
    operator: pack.operator,
  };
  const text = JSON.stringify(profile, null, 2);
  const op = String((profile as any).operator || pack.operator || "operator");

  const copy = async (s: string) => {
    await navigator.clipboard.writeText(s);
  };

  const download = () => {
    const blob = new Blob([text], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${op}-profile.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: "1rem" }}>
          <div>
            <h2>连接包（只显示一次）</h2>
            <p className="muted" style={{ margin: ".25rem 0 0" }}>
              复制后直接粘贴到客户端导入即可。关闭后无法再查看明文 token。
            </p>
          </div>
          <button className="icon-btn" onClick={onClose} title="关闭">
            <IconClose />
          </button>
        </div>
        <pre className="pack" style={{ marginTop: ".9rem" }}>
          {text}
        </pre>
        <div className="row" style={{ marginTop: ".9rem" }}>
          <button onClick={() => copy(text)}>
            <IconCopy />
            复制 JSON
          </button>
          <button className="secondary" onClick={download}>
            <IconDownload />
            下载 JSON
          </button>
          {pack.claim?.url && (
            <button className="secondary" onClick={() => copy(pack.claim!.url)}>
              复制领取链接
            </button>
          )}
          <button className="secondary" onClick={onClose}>
            关闭
          </button>
        </div>
        {pack.claim && (
          <p className="muted" style={{ marginTop: "0.75rem" }}>
            领取链接：{pack.claim.url}
            {pack.claim.expires_at ? ` · 过期 ${pack.claim.expires_at}` : ""}
          </p>
        )}
      </div>
    </div>
  );
}

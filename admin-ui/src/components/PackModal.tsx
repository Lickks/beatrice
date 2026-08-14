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
  // 扁平 client_profile：客户端导入用（AGENTS 约定 server_url + access_token + operator + display_name）
  const profile = pack.client_profile || {
    access_token: pack.access_token,
    operator: pack.operator,
  };
  const profileText = JSON.stringify(profile, null, 2);
  // 完整连接包信封：token_id / access_token / operator / label / client_profile / claim / note
  const fullText = JSON.stringify(pack, null, 2);
  const op = String((profile as any).operator || pack.operator || "operator");

  const copy = async (s: string) => {
    await navigator.clipboard.writeText(s);
  };

  const download = (text: string, filename: string) => {
    const blob = new Blob([text], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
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
              完整连接包 JSON 如下。关闭后无法再查看明文 token，请立即复制或下载。
            </p>
          </div>
          <button className="icon-btn" onClick={onClose} title="关闭">
            <IconClose />
          </button>
        </div>
        <pre className="pack" style={{ marginTop: ".9rem" }}>
          {fullText}
        </pre>
        <div className="row" style={{ marginTop: ".9rem" }}>
          <button onClick={() => copy(fullText)}>
            <IconCopy />
            复制完整 JSON
          </button>
          <button className="secondary" onClick={() => copy(profileText)}>
            复制 client_profile
          </button>
          <button className="secondary" onClick={() => download(fullText, `${op}-pack.json`)}>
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

import { useState } from "react";
import { copyText } from "../copyText";
import { IconCheck, IconClose, IconCopy } from "../icons";

export default function NodeCredentialModal({
  credential,
  title,
  onClose,
}: {
  credential: string;
  title: string;
  onClose: () => void;
}) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");

  const copy = async () => {
    const ok = await copyText(credential);
    setCopyState(ok ? "copied" : "failed");
    setTimeout(() => setCopyState("idle"), ok ? 1500 : 2500);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" onClick={(event) => event.stopPropagation()}>
        <div className="confirm-head">
          <h3>{title}</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <IconClose />
          </button>
        </div>
        <p className="muted" style={{ margin: ".5rem 0 .75rem" }}>
          凭证只显示这一次，关闭后无法再次获取。请立即复制并配置到执行节点。
        </p>
        <pre
          className="mono"
          style={{
            background: "rgba(128,128,128,.12)",
            padding: ".75rem 1rem",
            borderRadius: 8,
            fontSize: 15,
            userSelect: "all",
            wordBreak: "break-all",
            whiteSpace: "pre-wrap",
          }}
        >
          {credential}
        </pre>
        <div className="row" style={{ marginTop: ".85rem", justifyContent: "flex-end" }}>
          <button type="button" className="secondary" onClick={onClose}>我已保存</button>
          <button type="button" onClick={copy}>
            {copyState === "copied" ? <IconCheck /> : <IconCopy />}
            {copyState === "copied" ? "已复制" : copyState === "failed" ? "复制失败，请手动选择" : "复制凭证"}
          </button>
        </div>
      </div>
    </div>
  );
}

import { useState } from "react";
import { IconCheck, IconClose, IconCopy } from "../icons";

/**
 * 一次性密码弹窗：建号初始密码 / 重置密码共用。
 * 密码只在服务端响应里出现这一次；关闭后只能再次重置。
 */
export default function PasswordModal({
  operator,
  password,
  onClose,
}: {
  operator: string;
  password: string;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(password);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* 剪贴板不可用时用户可手动选择复制 */
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <h3>账号 {operator} 的密码</h3>
          <button className="icon-btn" onClick={onClose} aria-label="关闭">
            <IconClose />
          </button>
        </div>
        <p className="muted" style={{ margin: ".35rem 0 .75rem" }}>
          密码只显示这一次，关闭后无法再次查看（只能重新生成）。请立即复制并安全转交用户。
        </p>
        <pre
          className="mono"
          style={{
            background: "rgba(128,128,128,.12)",
            padding: ".75rem 1rem",
            borderRadius: 8,
            fontSize: 15,
            letterSpacing: ".5px",
            userSelect: "all",
            wordBreak: "break-all",
            whiteSpace: "pre-wrap",
          }}
        >
          {password}
        </pre>
        <div className="row" style={{ marginTop: ".85rem", justifyContent: "flex-end" }}>
          <button className="secondary" onClick={onClose}>
            我已保存
          </button>
          <button onClick={copy}>
            {copied ? <IconCheck /> : <IconCopy />}
            {copied ? "已复制" : "复制密码"}
          </button>
        </div>
      </div>
    </div>
  );
}

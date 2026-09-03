import { useMemo, useState } from "react";
import { copyText } from "../copyText";
import { IconCheck, IconClose, IconCopy } from "../icons";

/**
 * 一次性登录信息弹窗：建号初始密码 / 重置密码共用。
 * 密码只在服务端响应里出现这一次；关闭后只能再次重置。
 * 复制内容包含服务器地址、账号、密码，方便整段转给用户。
 */
export default function PasswordModal({
  operator,
  password,
  serverUrl,
  onClose,
}: {
  operator: string;
  password: string;
  serverUrl?: string;
  onClose: () => void;
}) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const text = useMemo(
    () =>
      [serverUrl ? `服务器地址：${serverUrl.replace(/\/+$/, "")}` : null, `账号：${operator}`, `密码：${password}`]
        .filter(Boolean)
        .join("\n"),
    [serverUrl, operator, password],
  );

  const copy = async () => {
    const ok = await copyText(text);
    setCopyState(ok ? "copied" : "failed");
    setTimeout(() => setCopyState("idle"), ok ? 1500 : 2500);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <h3>发给用户的登录信息</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <IconClose />
          </button>
        </div>
        <p className="muted" style={{ margin: ".35rem 0 .75rem" }}>
          密码只显示这一次，关闭后无法再次查看（只能重新生成）。请复制整段发给用户，用于桌面端登录。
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
          {text}
        </pre>
        <div className="row" style={{ marginTop: ".85rem", justifyContent: "flex-end" }}>
          <button type="button" className="secondary" onClick={onClose}>
            我已保存
          </button>
          <button type="button" onClick={copy}>
            {copyState === "copied" ? <IconCheck /> : <IconCopy />}
            {copyState === "copied" ? "已复制" : copyState === "failed" ? "复制失败，请手动选择" : "复制全部"}
          </button>
        </div>
      </div>
    </div>
  );
}

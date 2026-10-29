// 额度上限就地编辑：点值变输入框，Enter 保存，Esc 取消；也可以直接选「不限」「跟随默认」。
import { useState } from "react";
import { tokens } from "./common";

export const toTokens = (m: string) => Math.round(Number(m) * 1e6);

export default function QuotaLimitCell({
  override,
  effective,
  disabled,
  onSave,
}: {
  /** 个人覆盖：null 跟随默认，0 不限，>0 自定义 */
  override: number | null | undefined;
  /** 生效上限：null / 0 = 不限 */
  effective: number | null | undefined;
  disabled?: boolean;
  onSave: (value: number | null) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);

  const commit = async (value: number | null) => {
    setBusy(true);
    try {
      await onSave(value);
      setEditing(false);
    } finally {
      setBusy(false);
    }
  };
  const valid = Number(text) > 0;

  if (!editing) {
    return (
      <button
        type="button"
        className="mp-limit"
        disabled={disabled}
        title={disabled ? undefined : "点击修改上限"}
        onClick={() => {
          setText(override ? String(override / 1e6) : effective ? String(effective / 1e6) : "");
          setEditing(true);
        }}
      >
        {effective ? tokens(effective) : "不限"}
      </button>
    );
  }
  return (
    <span className="mp-limit-edit">
      <input
        autoFocus
        type="number"
        min="0.1"
        step="0.1"
        value={text}
        placeholder="百万 Token"
        aria-label="每档上限（百万 Token）"
        disabled={busy}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && valid) void commit(toTokens(text));
          if (event.key === "Escape") setEditing(false);
        }}
      />
      <span className="muted">M</span>
      <button type="button" className="sm" disabled={busy || !valid} onClick={() => void commit(toTokens(text))}>保存</button>
      <button type="button" className="secondary sm" disabled={busy} onClick={() => void commit(0)}>不限</button>
      <button type="button" className="secondary sm" disabled={busy || override == null} onClick={() => void commit(null)}>跟随默认</button>
      <button type="button" className="quiet sm" disabled={busy} onClick={() => setEditing(false)}>取消</button>
    </span>
  );
}

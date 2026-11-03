import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Copyable } from "./controls";
import { useEscape } from "./hooks";

/** 居中对话框外壳。Esc、点遮罩、关闭按钮都会退出；busy 时全部无效。 */
export function Modal({
  open,
  title,
  onClose,
  busy = false,
  footer,
  children,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  busy?: boolean;
  footer?: ReactNode;
  children: ReactNode;
}) {
  useEscape(open && !busy, onClose);
  if (!open) return null;
  return (
    <div
      className="overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className="dialog" role="dialog" aria-modal="true" aria-label={title}>
        <header className="dialog-head">
          <h2>{title}</h2>
          <button type="button" className="btn-icon" aria-label="关闭" disabled={busy} onClick={onClose}>
            ✕
          </button>
        </header>
        <div className="dialog-body">{children}</div>
        {footer && <footer className="dialog-foot">{footer}</footer>}
      </div>
    </div>
  );
}

/**
 * 居中单步确认。取消、点遮罩、Esc、关闭都放弃；确认中禁用并显示「处理中…」。
 * requireName 给出时，必须完整输入该名字才能确认（永久删除类）。
 */
export function ConfirmDialog({
  open,
  title,
  body,
  confirmLabel = "确认",
  cancelLabel = "取消",
  danger = false,
  busy = false,
  error,
  requireName,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  body: ReactNode;
  confirmLabel?: string;
  /** 默认「取消」 */
  cancelLabel?: string;
  danger?: boolean;
  busy?: boolean;
  /** 步骤内的错误文字 */
  error?: string | null;
  requireName?: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const [typed, setTyped] = useState("");
  useEffect(() => {
    if (open) setTyped("");
  }, [open]);
  const nameOk = !requireName || typed === requireName;
  return (
    <Modal
      open={open}
      title={title}
      onClose={onCancel}
      busy={busy}
      footer={
        <>
          <button type="button" className="btn" disabled={busy} onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            type="button"
            className={danger ? "btn btn-danger" : "btn btn-primary"}
            disabled={busy || !nameOk}
            onClick={onConfirm}
          >
            {busy ? "处理中…" : confirmLabel}
          </button>
        </>
      }
    >
      <div>{body}</div>
      {requireName && (
        <label className="impact-typed">
          <span>输入「{requireName}」以确认</span>
          <input className="input" value={typed} onChange={(e) => setTyped(e.target.value)} disabled={busy} />
        </label>
      )}
      {error && <p className="step-error">■ {error}</p>}
    </Modal>
  );
}

/**
 * 只显示一次的密码 / 凭证。只能按「我已保存」关闭；Esc 和点空白都无效。
 * 没有关闭按钮，调用方在 onSaved 里把 open 置为 false。
 */
export function OneTimeSecret({
  open,
  title,
  secret,
  hint,
  onSaved,
}: {
  open: boolean;
  title: string;
  secret: string;
  hint?: ReactNode;
  onSaved: () => void;
}) {
  if (!open) return null;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSaved();
  };
  return (
    <div className="overlay">
      <form className="dialog" role="dialog" aria-modal="true" aria-label={title} onSubmit={submit}>
        <header className="dialog-head">
          <h2>{title}</h2>
        </header>
        <div className="dialog-body">
          {hint && <p className="muted">{hint}</p>}
          <div className="secret-row">
            <code className="secret">{secret}</code>
            <Copyable value={secret} mono>
              复制
            </Copyable>
          </div>
        </div>
        <footer className="dialog-foot">
          <button type="submit" className="btn btn-primary">
            我已保存
          </button>
        </footer>
      </form>
    </div>
  );
}

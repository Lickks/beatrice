import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

// 结果提示：同一时间只一条，新的替换旧的。成功 4 秒、错误 8 秒；带「撤销」的点了就执行并立即收起。
export type ToastTone = "ok" | "error" | "info";
export type ToastInput = {
  text: string;
  tone?: ToastTone;
  undo?: { label?: string; run: () => void | Promise<void> };
};
type ToastState = ToastInput & { id: number };
type ToastValue = {
  notify: (t: ToastInput) => void;
  toast: ToastState | null;
  dismiss: () => void;
};

const Ctx = createContext<ToastValue | null>(null);
let seq = 0;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<ToastState | null>(null);
  const notify = useCallback((t: ToastInput) => setToast({ ...t, id: ++seq }), []);
  const dismiss = useCallback(() => setToast(null), []);

  useEffect(() => {
    if (!toast) return;
    const ms = toast.tone === "error" ? 8000 : 4000;
    const timer = window.setTimeout(() => setToast(null), ms);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const value = useMemo<ToastValue>(() => ({ notify, toast, dismiss }), [notify, toast, dismiss]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

function useToastCtx(): ToastValue {
  const v = useContext(Ctx);
  if (!v) throw new Error("ToastProvider 缺失");
  return v;
}

/** 返回 notify(input)，在任何页面触发结果提示。 */
export function useToast(): (t: ToastInput) => void {
  return useToastCtx().notify;
}

/** 放在主区底部（进行中带之上）。 */
export function ToastView() {
  const { toast, dismiss } = useToastCtx();
  if (!toast) return null;
  const mark = toast.tone === "error" ? "■" : toast.tone === "ok" ? "●" : "";
  const cls = toast.tone === "error" ? "tone-bad" : toast.tone === "ok" ? "tone-ok" : "";
  return (
    <div className="toast" role="status" key={toast.id}>
      <span className="toast-text">
        {mark && <span className={`${cls} mark-glyph`} aria-hidden>{mark} </span>}
        {toast.text}
      </span>
      {toast.undo && (
        <button
          type="button"
          className="btn toast-undo"
          onClick={() => {
            const run = toast.undo!.run;
            dismiss();
            void run();
          }}
        >
          {toast.undo.label ?? "撤销"}
        </button>
      )}
    </div>
  );
}

import { Link, type To } from "react-router-dom";
import type { ReactNode } from "react";
import { hhmm } from "../format";
import { friendlyError } from "../errors";

/** 页面级错误条：页头下一条，可带重试。message 可以是 Error 或文案。 */
export function ErrorBar({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <div className="error-bar" role="alert">
      <span>■ {friendlyError(error)}</span>
      {onRetry && (
        <button type="button" className="link" onClick={onRetry}>
          重试
        </button>
      )}
    </div>
  );
}

/**
 * 块级状态。hasData=false 时：加载中 / 读取失败 · 重试 / 空（显示 children，children 里放 EmptyState）。
 * hasData=true 且 error 时：块内一行「读取失败 · 重试」，旁边写「上次更新于 HH:mm」，children 照常显示旧数据。
 */
export function BlockState({
  loading = false,
  error,
  onRetry,
  updatedAt,
  hasData = false,
  children,
}: {
  loading?: boolean;
  /** 真值即失败；原因在页面级错误条里说，这里只给一行。 */
  error?: unknown;
  onRetry?: () => void;
  updatedAt?: Date | null;
  hasData?: boolean;
  children?: ReactNode;
}) {
  const failLine = error ? (
    <div className="block-state">
      <span className="tone-bad">■ 读取失败</span>
      <span>·</span>
      <button type="button" className="link" onClick={onRetry}>
        重试
      </button>
      {hasData && updatedAt && <span className="muted">上次更新于 {hhmm(updatedAt)}</span>}
    </div>
  ) : null;

  if (!hasData) {
    if (error) return failLine;
    if (loading) return <div className="block-state muted">加载中…</div>;
    return <>{children}</>;
  }
  return (
    <>
      {failLine}
      {children}
    </>
  );
}

/** 空状态；加载中显示「加载中…」，否则显示 text。 */
export function EmptyState({ loading = false, text }: { loading?: boolean; text: string }) {
  return <div className="empty-state muted">{loading ? "加载中…" : text}</div>;
}

/** 返回上一级的链接，如「‹ 账号」。 */
export function BackLink({ to, children }: { to: To; children: ReactNode }) {
  return (
    <Link to={to} className="back-link">
      ‹ {children}
    </Link>
  );
}

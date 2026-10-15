/**
 * AWB Server 额度闸拒发时错误 message 里带的标记，与 Server
 * `awb_common/quota/token.py` 的 `QUOTA_EXCEEDED_CODE`、`maker-cc-manager` 的
 * `QUOTA_EXCEEDED_ERROR_CODE` 逐字相同。两个引擎的桥都把它放在给用户看的中文提示前面
 * （Claude 经 RpcClientError 的 `[code] message`，Codex 由 Server 直接拼进 message）。
 */
const QUOTA_REJECTION_MARKER = '[QUOTA_EXCEEDED] ';

/** 额度拒发 → 剥掉内部码只留给用户看的提示；不是额度拒发 → null。 */
export function quotaRejectionMessage(error: string): string | null {
  const index = error.indexOf(QUOTA_REJECTION_MARKER);
  if (index < 0) return null;
  return error.slice(index + QUOTA_REJECTION_MARKER.length).trim() || null;
}

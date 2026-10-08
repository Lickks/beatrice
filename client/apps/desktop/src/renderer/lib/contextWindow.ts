export const DEFAULT_CONTEXT_WINDOW = 200_000;

interface ResolveDisplayContextWindowOptions {
  sdkContextWindow: number;
  modelContextWindow?: number;
  verifiedContextWindow?: number | null;
}

/**
 * Resolve the context window shown in the renderer.
 *
 * SDK/modelUsage values are normally runtime ground truth, but 200K is also
 * Claude Code's unknown-model default and can remain in session state after a
 * model switch. Maker capabilities are more accurate for provider-routed models.
 */
export function resolveDisplayContextWindow({
  sdkContextWindow,
  modelContextWindow,
  verifiedContextWindow,
}: ResolveDisplayContextWindowOptions): number {
  // Restored snapshots and SDK values share this slot. Only route-verified
  // metadata may supersede it, matching the host's runtime normalization.
  if (Number.isFinite(verifiedContextWindow) && (verifiedContextWindow ?? 0) > 0) {
    return Math.floor(verifiedContextWindow!);
  }
  const configured =
    Number.isFinite(modelContextWindow) && (modelContextWindow ?? 0) > 0
      ? Math.floor(modelContextWindow!)
      : undefined;
  const sdk =
    Number.isFinite(sdkContextWindow) && sdkContextWindow > 0
      ? Math.floor(sdkContextWindow)
      : undefined;

  if (configured && (!sdk || (sdk <= DEFAULT_CONTEXT_WINDOW && configured > sdk))) {
    return configured;
  }

  return sdk ?? configured ?? DEFAULT_CONTEXT_WINDOW;
}

/**
 * 已用 token 占窗口的百分比，钳制在 [0,100]；窗口未知(≤0)时返回 0。
 *
 * 圆环的进度/配色与「上下文占用提示」共用这一份口径 —— 两处各算一遍，迟早会漂移成
 * 「圆环变黄但提示不出现」这类对不上的现象。
 */
export function contextUsagePercent(usedTokens: number, contextWindow: number): number {
  if (!(contextWindow > 0)) return 0;
  const used = Math.min(Math.max(0, usedTokens), contextWindow);
  return Math.min(100, Math.max(0, (used / contextWindow) * 100));
}

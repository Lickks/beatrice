import type { feishuIm as FeishuTransport, wechatIm as WechatTransport } from '../im';

export const feishuIm: typeof FeishuTransport | null = null;
export const wechatIm: typeof WechatTransport | null = null;

export function initDesktopIm(): void {}
export function startImConnection(): void {}
export async function stopImConnection(_reason: string): Promise<void> {}

export function createFeishuDesktopConfirmNotifier(): (sessionId: string, what: string) => void {
  return () => {};
}
